const { NotFoundError } = require('../utils/errors');
const { toCents } = require('../utils/money');

const MONTH_ABBR = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

function invoicePeriodKey(date) {
  return `${String(date.getFullYear()).slice(-2)}${MONTH_ABBR[date.getMonth()]}`;
}

function formatInvoiceNo(seq, date) {
  return `${invoicePeriodKey(date)}_SF1_${String(seq).padStart(4, '0')}`;
}

// The chosen local calendar date combined with the current local time, so bills
// entered for the same date still sort in the order they were made.
function resolveBillDate(billDate) {
  const date = new Date();
  if (billDate) {
    const [year, month, day] = billDate.split('-').map(Number);
    date.setFullYear(year, month - 1, day);
  }
  return date;
}

// Same format as SQLite's datetime('now'): UTC "YYYY-MM-DD HH:MM:SS".
function toSqliteUTC(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function createBillsService(db) {
  const nextCounterStmt = db.prepare(`
    INSERT INTO counters (name, value) VALUES (@name, 1)
    ON CONFLICT(name) DO UPDATE SET value = value + 1
    RETURNING value
  `);
  const getItemStmt = db.prepare('SELECT * FROM items WHERE id = ?');
  const insertBillStmt = db.prepare(`
  INSERT INTO bills (
    invoice_no, subtotal, bill_discount_type, bill_discount_value, bill_discount_amount,
    taxable_amount, vat_percent, vat_amount, grand_total,
    payment_method, amount_paid, change_given, status, customer_id,
    supplier_name, supplier_address, supplier_phone, supplier_tin, supplier_vat_number,
    customer_name, customer_address, customer_phone, customer_tin, customer_vat_number,
    delivery_date, place_of_supply, additional_info, created_at
  ) VALUES (
    @invoiceNo, @subtotal, @billDiscountType, @billDiscountValue, @billDiscountAmount,
    @taxableAmount, @vatPercent, @vatAmount, @grandTotal,
    @paymentMethod, @amountPaid, @changeGiven, 'COMPLETED', @customerId,
    @supplierName, @supplierAddress, @supplierPhone, @supplierTin, @supplierVatNumber,
    @customerName, @customerAddress, @customerPhone, @customerTin, @customerVatNumber,
    @deliveryDate, @placeOfSupply, @additionalInfo, @createdAt
  )
`);
  const insertBillItemStmt = db.prepare(`
    INSERT INTO bill_items (
      bill_id, item_id, item_code, item_name, unit, qty, rate, cost_price,
      discount_type, discount_value, discount_amount, line_total
    ) VALUES (
      @billId, @itemId, @itemCode, @itemName, @unit, @qty, @rate, @costPrice,
      @discountType, @discountValue, @discountAmount, @lineTotal
    )
  `);
  const insertStockMovementStmt = db.prepare(`
    INSERT INTO stock_movements (item_id, type, qty_change, unit_cost, reference_id, note)
    VALUES (@itemId, 'SALE', @qtyChange, @unitCost, @referenceId, NULL)
  `);
  const updateStockStmt = db.prepare('UPDATE items SET stock_qty = stock_qty - @qty WHERE id = @itemId');
  const deleteBillItemsStmt = db.prepare('DELETE FROM bill_items WHERE bill_id = ?');
  const deleteBillStmt = db.prepare('DELETE FROM bills WHERE id = ?');

  function getBillById(id) {
    const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(id);
    if (!bill) throw new NotFoundError(`Bill ${id} not found`);
    const items = db.prepare('SELECT * FROM bill_items WHERE bill_id = ? ORDER BY id').all(id);
    return { ...bill, items };
  }

  function deleteBill(id) {
    getBillById(id); // throws NotFoundError if it doesn't exist
    const txn = db.transaction(() => {
      deleteBillItemsStmt.run(id);
      deleteBillStmt.run(id);
    });
    txn();
  }

  const listBillsStmt = db.prepare(`
    SELECT id, invoice_no, created_at, payment_method, grand_total, status
    FROM bills ORDER BY created_at DESC LIMIT @limit OFFSET @offset
  `);
  const searchBillsStmt = db.prepare(`
    SELECT id, invoice_no, created_at, payment_method, grand_total, status
    FROM bills WHERE invoice_no LIKE @pattern OR created_at LIKE @pattern
    ORDER BY created_at DESC LIMIT @limit OFFSET @offset
  `);

  function listBills({ search, limit = 100, offset = 0 } = {}) {
    const trimmed = search?.trim();
    if (trimmed) {
      return searchBillsStmt.all({ pattern: `%${trimmed}%`, limit, offset });
    }
    return listBillsStmt.all({ limit, offset });
  }

  function computeDiscountCents(type, value, baseCents) {
    if (type === 'PERCENT') return Math.round(baseCents * (value / 100));
    if (type === 'FLAT') return Math.min(Math.round(toCents(value)), baseCents);
    return 0;
  }

  function createBill(input) {
    const txn = db.transaction(() => {
      const billDate = resolveBillDate(input.billDate);
      const { value: seq } = nextCounterStmt.get({ name: `invoice_${invoicePeriodKey(billDate)}` });
      const invoiceNo = formatInvoiceNo(seq, billDate);

      const lineComputations = input.items.map((line) => {
        const item = getItemStmt.get(line.itemId);
        if (!item) throw new Error(`Item ${line.itemId} not found`);
        if (!item.is_active) throw new Error(`Item ${line.itemId} is not active`);

        const rateCents = toCents(line.rate);
        const grossCents = Math.round(rateCents * line.qty);
        const discountAmountCents = computeDiscountCents(line.discountType, line.discountValue, grossCents);
        const lineTotalCents = grossCents - discountAmountCents;

        return { item, line, rateCents, discountAmountCents, lineTotalCents };
      });

      const subtotalCents = lineComputations.reduce((sum, l) => sum + l.lineTotalCents, 0);

      const billDiscountAmountCents = computeDiscountCents(
        input.billDiscountType,
        input.billDiscountValue,
        subtotalCents,
      );
      const taxableAmountCents = subtotalCents - billDiscountAmountCents;

      const vatPercent = input.vatPercent;
      const vatAmountCents = Math.round(taxableAmountCents * (vatPercent / 100));
      const grandTotalCents = taxableAmountCents + vatAmountCents;

      let amountPaidCents;
      let changeGivenCents;
      if (input.paymentMethod === 'CASH') {
        amountPaidCents = toCents(input.amountPaid);
        if (amountPaidCents < grandTotalCents) {
          throw new Error('amountPaid is less than grandTotal for CASH payment');
        }
        changeGivenCents = amountPaidCents - grandTotalCents;
      } else if (input.paymentMethod === 'CARD' || input.paymentMethod === 'OTHER' || input.paymentMethod === 'CHEQUE') {
        amountPaidCents = grandTotalCents;
        changeGivenCents = 0;
      } else {
        amountPaidCents = input.amountPaid !== undefined ? toCents(input.amountPaid) : 0;
        changeGivenCents = Math.max(0, amountPaidCents - grandTotalCents);
      }

      const billInfo = insertBillStmt.run({
        invoiceNo,
        subtotal: subtotalCents,
        billDiscountType: input.billDiscountType ?? null,
        billDiscountValue: input.billDiscountValue ?? 0,
        billDiscountAmount: billDiscountAmountCents,
        taxableAmount: taxableAmountCents,
        vatPercent,
        vatAmount: vatAmountCents,
        grandTotal: grandTotalCents,
        paymentMethod: input.paymentMethod,
        amountPaid: amountPaidCents,
        changeGiven: changeGivenCents,
        customerId: input.customerId ?? null,
        supplierName: input.supplierName ?? '',
        supplierAddress: input.supplierAddress ?? '',
        supplierPhone: input.supplierPhone ?? '',
        supplierTin: input.supplierTin ?? '',
        supplierVatNumber: input.supplierVatNumber ?? '',
        customerName: input.customerName ?? '',
        customerAddress: input.customerAddress ?? '',
        customerPhone: input.customerPhone ?? '',
        customerTin: input.customerTin ?? '',
        customerVatNumber: input.customerVatNumber ?? '',
        deliveryDate: input.deliveryDate ?? '',
        placeOfSupply: input.placeOfSupply ?? '',
        additionalInfo: input.additionalInfo ?? '',
        createdAt: toSqliteUTC(billDate),
      });
      const billId = billInfo.lastInsertRowid;

      for (const l of lineComputations) {
        insertBillItemStmt.run({
          billId,
          itemId: l.item.id,
          itemCode: l.item.code,
          itemName: l.item.name,
          unit: l.item.unit,
          qty: l.line.qty,
          rate: l.rateCents,
          costPrice: l.item.cost_price,
          discountType: l.line.discountType ?? null,
          discountValue: l.line.discountValue ?? 0,
          discountAmount: l.discountAmountCents,
          lineTotal: l.lineTotalCents,
        });
        insertStockMovementStmt.run({
          itemId: l.item.id,
          qtyChange: -l.line.qty,
          unitCost: l.item.cost_price,
          referenceId: billId,
        });
        updateStockStmt.run({ qty: l.line.qty, itemId: l.item.id });
      }

      return billId;
    });

    const billId = txn();
    return getBillById(billId);
  }

  return { createBill, getBillById, listBills, deleteBill };
}

module.exports = { createBillsService };