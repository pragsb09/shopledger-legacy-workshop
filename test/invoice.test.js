const assert = require('node:assert/strict');
const { test } = require('node:test');
const app = require('../server');
const store = require('../lib/store');
const invoice = require('../lib/invoice');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');
const orderRoutes = require('../routes/orders');
const reportRoutes = require('../routes/reports');

test('invoice shows the billed GST and total for a discounted mixed-slab order', () => {
  const order = {
    id: 1001,
    coupon: 'SAVE10',
    subtotal: 2000,
    discount: 150,
    tax: 157.25,
    total: 2007.25,
    items: [
      { name: 'Rice', hsn: '1006', price: 500, qty: 2 },
      { name: 'Ghee', hsn: '0405', price: 1000, qty: 1 }
    ]
  };
  const { discount, tax, cgst, sgst, total, rows } = invoice.computeInvoiceFigures(order);
  assert.deepEqual({ discount, tax, cgst, sgst, total, gstByLine: rows.map((row) => [row.gstPercent, row.lineTax]) }, {
    discount: 150, tax: 157.25, cgst: 78.63, sgst: 78.62, total: 2007.25,
    gstByLine: [[5, 46.25], [12, 111]]
  });
});

function invokeRoute(router, method, path, req) {
  const layer = router.stack.find(({ route }) => route?.path === path && route.methods[method]);
  assert.ok(layer, `Expected ${method.toUpperCase()} ${path} to be registered`);
  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
    },
    json(body) {
      this.send(body);
    }
  };
  layer.route.dispatch({ method: method.toUpperCase(), ...req }, response, (error) => {
    assert.ifError(error);
  });
  return response;
}

test('capped SAVE10 Khata checkout and its invoice agree on discount, GST and total', (t) => {
  const db = {
    nextOrderId: 1001,
    products: [
      { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 500, stock: 10 },
      { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 1000, stock: 10 }
    ],
    orders: [],
    customers: [{ id: 1, name: 'Meera', openingBalance: 10 }]
  };
  t.mock.method(store, 'read', () => db);
  const write = t.mock.method(store, 'write', () => {});
  const body = {
    items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }],
    coupon: ' save10 ',
    paymentMode: 'khata',
    customerId: 1
  };
  const previewResponse = invokeRoute(reportRoutes, 'post', '/pricing/preview', { body });
  assert.equal(previewResponse.statusCode, 200);
  const { totals, couponStatus } = previewResponse.body;
  assert.equal(couponStatus.code, 'SAVE10');
  assert.deepEqual(totals, {
    subtotal: 2000, discount: 150, taxable: 1850, tax: 157.25,
    cgst: 78.63, sgst: 78.62, total: 2007.25,
    lines: [
      { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5, gross: 1000, discount: 75, taxable: 925, tax: 46.25, net: 971.25 },
      { id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12, gross: 1000, discount: 75, taxable: 925, tax: 111, net: 1036 }
    ]
  });

  const orderResponse = invokeRoute(orderRoutes, 'post', '/orders', { body });
  assert.equal(orderResponse.statusCode, 201);
  const order = orderResponse.body;
  assert.deepEqual(db.orders, [order]);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(write.mock.calls[0].arguments[0], db);
  const { coupon, subtotal, discount, tax, total } = order;
  assert.deepEqual({ coupon, subtotal, discount, tax, total }, {
    coupon: 'SAVE10', subtotal: 2000, discount: 150, tax: 157.25, total: 2007.25
  });
  assert.deepEqual(db.products.map((product) => product.stock), [8, 9]);
  assert.equal(db.customers[0].totalBilled, 2007.25);
  assert.equal(db.customers[0].balance, 2017.25);

  assert.deepEqual(invoice.computeInvoiceFigures(order), {
    subtotal: 2000, discount: 150, tax: 157.25, cgst: 78.63, sgst: 78.62, total: 2007.25,
    rows: [
      { name: 'Rice', sku: 'RICE', hsn: '1006', qty: 2, price: 500, gstPercent: 5, line: 1000, lineTax: 46.25 },
      { name: 'Ghee', sku: 'GHEE', hsn: '0405', qty: 1, price: 1000, gstPercent: 12, line: 1000, lineTax: 111 }
    ]
  });
  const invoiceResponse = invokeRoute(app._router, 'get', '/orders/:id/invoice', { params: { id: String(order.id) } });
  assert.equal(invoiceResponse.statusCode, 200);
  const html = invoiceResponse.body;
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹157\.25/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2007\.25/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  assert.deepEqual(reports.getGstReconciliation(db), {
    totalChecked: 1, mismatchCount: 0, totalDelta: 0,
    rows: [{
      orderId: 1001, date: order.date, customer: 'Meera', coupon: 'SAVE10',
      ledgerSubtotal: 2000, ledgerDiscount: 150, ledgerTax: 157.25, ledgerTotal: 2007.25,
      invoiceDiscount: 150, invoiceTax: 157.25, invoiceTotal: 2007.25, delta: 0, matched: true
    }]
  });
});

test('cash figures agree for an undiscounted item at the default GST rate', () => {
  const items = [{ name: 'Tea', price: 100, qty: 2 }];
  const billed = pricing.computeTotals(items, '');
  assert.equal(billed.total, 236);
  const order = { ...billed, items, paymentMode: 'cash' };
  const { tax, cgst, sgst, total } = invoice.computeInvoiceFigures(order);
  assert.deepEqual({ tax, cgst, sgst, total }, { tax: 36, cgst: 18, sgst: 18, total: 236 });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice uses the same decimal, zero and whole-percentage GST rates as checkout', () => {
  const items = [
    { name: 'Decimal rate', price: 100, qty: 1, hsn: '1006', gstRate: 0.05 },
    { name: 'Zero rate', price: 100, qty: 1, hsn: '0405', gstRate: 0 },
    { name: 'Whole percentage', price: 100, qty: 1, hsn: '0902', gstRate: 12 }
  ];
  const billed = pricing.computeTotals(items, '');
  const printed = invoice.computeInvoiceFigures({ items });
  assert.deepEqual(billed.lines.map((line) => [line.gstPercent, line.tax]), [[5, 5], [0, 0], [12, 12]]);
  assert.deepEqual(printed.rows.map((row) => [row.gstPercent, row.lineTax]), [[5, 5], [0, 0], [12, 12]]);
  assert.equal(billed.total, 317);
  assert.equal(printed.total, 317);
});

test('invoice uses checkout eligibility rules for stored coupon codes', () => {
  const items = [{ name: 'Tea', price: 20, qty: 1 }];
  for (const coupon of ['FLAT50', 'DIWALI20']) {
    const billed = pricing.computeTotals(items, coupon);
    assert.equal(billed.discount, 0);
    assert.equal(billed.total, 23.6);
    const printed = invoice.computeInvoiceFigures({ items, coupon });
    assert.equal(printed.discount, 0);
    assert.equal(printed.total, 23.6);
  }
});

test('invoice and checkout sum rounded line GST amounts the same way', () => {
  const items = [
    { name: 'First line', price: 0.1, qty: 1, gstRate: 5 },
    { name: 'Second line', price: 0.1, qty: 1, gstRate: 5 }
  ];
  const billed = pricing.computeTotals(items, '');
  const printed = invoice.computeInvoiceFigures({ items });
  assert.deepEqual(billed.lines.map((line) => line.tax), [0.01, 0.01]);
  assert.deepEqual(printed.rows.map((row) => row.lineTax), [0.01, 0.01]);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [0.02, 0.01, 0.01, 0.22]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.02, 0.01, 0.01, 0.22]);
});

test('CURRENT BEHAVIOUR: a GST-only mismatch is reported even when the invoice shows no notice', () => {
  const order = {
    id: 1001, items: [{ name: 'Rice', price: 100, qty: 1, hsn: '1006' }],
    subtotal: 100, discount: 0, tax: 18, total: 105
  };
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
  const reconciliation = reports.getGstReconciliation({ orders: [order] });
  assert.equal(reconciliation.mismatchCount, 1);
  assert.equal(reconciliation.totalDelta, 0);
  const [row] = reconciliation.rows;
  assert.equal(row.ledgerTax, 18);
  assert.equal(row.invoiceTax, 5);
  assert.equal(row.matched, false);
});
