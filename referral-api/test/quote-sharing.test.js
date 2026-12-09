const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { handle } = require("../src/quotes/sharing");
test("publication, recipient isolation and printable snapshot", async () => {
  const tenant = randomUUID(), owner = randomUUID(), recipient = randomUUID();
  const settings = { enabled:"true", origin:"https://quotes.example.org", tenant };
  const rows = new Map();
  const table = {
    createEntity: async row => rows.set(row.rowKey,row),
    getEntity: async (partition,id) => { assert.equal(partition,tenant); return rows.get(id); }
  };
  const quote = { schema:"easy.quote",version:2,quoteNumber:"Q1",quoteDate:"2026-12-09",currency:"R",vatRate:15,
    client:{name:"Client",company:"",email:"",phone:""},terms:"<review>",items:[{description:"Support",qty:2,unit:100,discount:10}] };
  const form = new FormData();
  form.set("quote",new Blob([JSON.stringify(quote)]),"quote.json");
  form.set("recipient",recipient); form.set("role","Quote.Customer");
  function request(method, oid, role, id, origin=settings.origin, tid=tenant) {
    const claims = Object.entries({oid,tid,roles:role}).map(([typ,val])=>({typ,val}));
    const headers = new Headers({origin});
    if (oid) headers.set("x-ms-client-principal",Buffer.from(JSON.stringify({auth_typ:"aad",claims})).toString("base64"));
    return {method,params:{id},headers,formData:async()=>form};
  }
  const run = (...args) => handle(request(...args),settings,table);
  assert.equal((await run("GET")).status,401);
  assert.equal((await run("POST",recipient,"Quote.Customer")).status,403);
  assert.equal((await run("POST",owner,"Quote.Staff",null,"https://elsewhere.invalid")).status,403);
  assert.equal((await run("POST",owner,"Quote.Staff")).status,303);
  const [id] = rows.keys();
  const shared = await run("GET",recipient,"Quote.Customer",id);
  assert.equal(shared.status,200); assert.match(shared.body,/R 207.00/); assert.match(shared.body,/&lt;review&gt;/);
  assert.equal((await run("GET",owner,"Quote.Staff",id)).status,200);
  assert.equal((await run("GET",randomUUID(),"Quote.Customer",id)).status,404);
  assert.equal((await run("GET",randomUUID(),"Quote.Staff",id)).status,404);
  assert.equal((await run("GET",recipient,"Quote.Partner",id)).status,404);
  assert.equal((await run("GET",recipient,"Quote.Customer",id,settings.origin,randomUUID())).status,403);
  form.set("role","Quote.Partner");
  assert.equal((await run("POST",owner,"Quote.Staff")).status,303);
  const partnerId = [...rows.keys()][1];
  assert.equal((await run("GET",recipient,"Quote.Partner",partnerId)).status,200);
  assert.equal((await run("GET",recipient,"Quote.Customer",partnerId)).status,404);
  assert.equal((await handle(request("GET",owner,"Quote.Staff"),{...settings,enabled:"false"},table)).status,503);
});
