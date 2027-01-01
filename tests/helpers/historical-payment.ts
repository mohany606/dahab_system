import assert from 'node:assert/strict';

/** Imported pre-shift records cannot be created through today's mandatory-shift sale API. */
export function seedHistoricalPaidBill(
  db: any,
  productId: string,
  method: string,
  cashierId: string,
  extra: Record<string, unknown> = {},
) {
  const product = db.prepare('SELECT * FROM products WHERE id=?').get(productId);
  assert.ok(product);
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const orderId = Number(
    db
      .prepare(`INSERT INTO orders(order_number,user_id,type,status,subtotal,total,created_at,updated_at)
    VALUES(?,?,'takeaway','completed',?,?,?,?)`)
      .run('LEGACY-' + crypto.randomUUID(), cashierId, product.price, product.price, stamp, stamp)
      .lastInsertRowid,
  );
  db.prepare(`INSERT INTO order_items(order_id,product_id,product_name,unit_price,quantity,subtotal,total,status)
    VALUES(?,?,?,?,1,?,?,'served')`).run(
    orderId,
    productId,
    product.name,
    product.price,
    product.price,
    product.price,
  );
  const payments = [
    { method, amount: product.price, timestamp: stamp, cash_session_id: 0, ...extra },
  ];
  const billId = Number(
    db
      .prepare(`INSERT INTO bills(bill_number,order_id,subtotal,total,paid_amount,balance,payment_status,payment_details,paid_at,created_at,updated_at)
    VALUES(?,?,?,?,?,0,'paid',?,?,?,?)`)
      .run(
        'LEGACY-BILL-' + orderId,
        orderId,
        product.price,
        product.price,
        product.price,
        JSON.stringify(payments),
        stamp,
        stamp,
        stamp,
      ).lastInsertRowid,
  );
  return {
    order: db.prepare('SELECT * FROM orders WHERE id=?').get(orderId),
    bill: {
      ...db.prepare('SELECT * FROM bills WHERE id=?').get(billId),
      payment_details: payments,
    },
  };
}

/** Convert only isolated preparation data to the historical sessionless shape under test. */
export function markHistoricalSessionless(db: any, billIds: number[]) {
  for (const id of billIds) {
    const bill = db.prepare('SELECT payment_details FROM bills WHERE id=?').get(id);
    const payments = JSON.parse(bill.payment_details).map((p: any) => ({
      ...p,
      cash_session_id: 0,
    }));
    db.prepare('UPDATE bills SET payment_details=? WHERE id=?').run(JSON.stringify(payments), id);
  }
  db.prepare(
    "UPDATE cash_sessions SET status='closed',closed_at=CURRENT_TIMESTAMP WHERE status='open'",
  ).run();
}
