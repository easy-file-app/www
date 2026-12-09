"use strict";
const { randomUUID } = require("node:crypto");
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const roles = ["Quote.Staff", "Quote.Partner", "Quote.Customer"];
const escape = value => String(value).replace(/[&<>"']/g, c => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"}[c]));
const fail = status => { throw Object.assign(new Error("Request rejected"), { status }); };

function identity(encoded, tenant) {
  let principal;
  try { principal = JSON.parse(Buffer.from(encoded || "", "base64").toString()); } catch { fail(401); }
  if (principal?.auth_typ !== "aad" || !Array.isArray(principal.claims)) fail(401);
  const claims = principal.claims;
  const claim = (...types) => claims.find(c => types.includes(c.typ))?.val;
  const tid = claim("tid", "http://schemas.microsoft.com/identity/claims/tenantid");
  const oid = claim("oid", "http://schemas.microsoft.com/identity/claims/objectidentifier");
  if (!uuid.test(tenant) || tid?.toLowerCase() !== tenant.toLowerCase() || !uuid.test(oid)) fail(403);
  const assigned = claims.filter(c => ["roles","http://schemas.microsoft.com/ws/2008/06/identity/claims/role"].includes(c.typ)).map(c => c.val);
  if (!roles.some(role => assigned.includes(role))) fail(403);
  return { tenant: tenant.toLowerCase(), oid: oid.toLowerCase(), roles: assigned };
}

function quoteSnapshot(q) {
  const string = (s, max) => typeof s === "string" && s.length <= max;
  const number = (n, max) => Number.isFinite(n) && n >= 0 && n <= max;
  if (q?.schema !== "easy.quote" || q.version !== 2 || !string(q.quoteNumber, 100) || !q.quoteNumber.trim()
    || !/^\d{4}-\d{2}-\d{2}$/.test(q.quoteDate) || !["R","$","€"].includes(q.currency)
    || !number(q.vatRate, 100) || !string(q.terms, 8000) || !Array.isArray(q.items)
    || !q.items.length || q.items.length > 200) fail(400);
  const client = {};
  for (const key of ["name","company","email","phone"]) {
    if (!string(q.client?.[key], 500)) fail(400);
    client[key] = q.client[key];
  }
  const items = q.items.map(item => {
    if (!string(item?.description, 1500) || !number(item.qty, 1e9) || !number(item.unit, 1e9) || !number(item.discount, 100)) fail(400);
    return { description:item.description, qty:item.qty, unit:item.unit, discount:item.discount };
  });
  return { quoteNumber:q.quoteNumber, quoteDate:q.quoteDate, currency:q.currency, vatRate:q.vatRate, terms:q.terms, client, items };
}

function page(status, content, headers = {}) {
  return { status, headers: { "Content-Type":"text/html; charset=utf-8", "Cache-Control":"private, no-store", "Referrer-Policy":"no-referrer", "X-Content-Type-Options":"nosniff",
    "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", ...headers },
    body:'<!doctype html><html lang="en-ZA"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect quotations</title><style>body{font:1rem/1.5 system-ui;max-width:60rem;margin:3rem auto;padding:0 1rem}label{display:block;margin:1rem 0}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.4rem;border-bottom:1px solid}p{white-space:pre-wrap;overflow-wrap:anywhere}@media print{.screen{display:none}}</style><main>'+content+'</main></html>' };
}

function printable(q) {
  const money = n => escape(q.currency) + " " + n.toFixed(2);
  let subtotal = 0;
  const rows = q.items.map(i => {
    const line = i.qty * i.unit * (1 - i.discount / 100);
    subtotal += line;
    return '<tr><td>'+escape(i.description)+'</td><td>'+i.qty+'</td><td>'+money(i.unit)+'</td><td>'+i.discount+'%</td><td>'+money(line)+'</td></tr>';
  }).join("");
  const vat = subtotal * q.vatRate / 100;
  return '<h1>Quotation '+escape(q.quoteNumber)+'</h1><p>'+escape(q.quoteDate)+'</p><p>'+Object.values(q.client).filter(Boolean).map(escape).join("<br>")+'</p><table><thead><tr><th>Description</th><th>Qty</th><th>Unit price</th><th>Discount</th><th>Amount</th></tr></thead><tbody>'+rows+'</tbody></table><p>Subtotal '+money(subtotal)+'<br>VAT ('+q.vatRate+'%) '+money(vat)+'<br><strong>Total '+money(subtotal+vat)+'</strong></p><p>'+escape(q.terms)+'</p><p class="screen">Use your browser’s Print command to print or save a PDF.</p>';
}

async function handle(request, settings, table) {
  try {
    if (settings.enabled !== "true" || !uuid.test(settings.tenant) || !settings.origin) fail(503);
    const user = identity(request.headers.get("x-ms-client-principal"), settings.tenant);
    const staff = user.roles.includes(roles[0]);
    const id = request.params.id;
    if (request.method === "GET" && !id) {
      return page(200, staff ? '<h1>Publish a quotation</h1><form method="post" enctype="multipart/form-data"><label>Quote exported from Easy Quote <input required type="file" name="quote" accept=".json"></label><label>Recipient Entra object ID in this tenant <input name="recipient" required></label><label>Recipient role <select name="role"><option>Quote.Customer</option><option>Quote.Partner</option></select></label><button>Publish to this recipient</button></form>' : '<h1>Shared quotations</h1><p>Open the quotation link supplied by your account manager.</p>');
    }
    if (request.method === "POST" && !id) {
      if (!staff || request.headers.get("origin") !== settings.origin) fail(403);
      const form = await request.formData().catch(() => fail(400));
      const recipient = form.get("recipient"), role = form.get("role"), file = form.get("quote");
      if (!uuid.test(recipient) || !roles.slice(1).includes(role) || !file || typeof file.text !== "function" || file.size > 30000) fail(400);
      let raw;
      try { raw = JSON.parse(await file.text()); } catch { fail(400); }
      const snapshot = JSON.stringify(quoteSnapshot(raw));
      const rowKey = randomUUID();
      await table.createEntity({ partitionKey:user.tenant, rowKey, owner:user.oid, recipient:recipient.toLowerCase(), role, snapshot });
      return page(303, "", { Location:"/api/connect-quotes/"+rowKey });
    }
    if (request.method !== "GET" || !uuid.test(id)) fail(404);
    const row = await table.getEntity(user.tenant, id);
    const owner = staff && user.oid === row.owner;
    if (!owner && !(user.oid === row.recipient && user.roles.includes(row.role))) fail(404);
    return page(200, printable(JSON.parse(row.snapshot)) + (owner ? '<p class="screen">Copy this page address and share it with the assigned recipient.</p>' : ''));
  } catch (error) {
    const status = error.statusCode === 404 ? 404 : ([400,401,403,404,503].includes(error.status) ? error.status : 503);
    return page(status, '<h1>'+({400:"Invalid quotation or recipient",401:"Sign-in required",403:"Access denied",404:"Quotation unavailable",503:"Sharing service unavailable"}[status])+'</h1>');
  }
}
module.exports = { handle };
