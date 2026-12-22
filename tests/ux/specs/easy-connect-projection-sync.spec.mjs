import { test, expect } from '@playwright/test';

const SESSION_ID='projection-test-session';
const TICKET='projection-test-ticket';
// The mock must be HTTPS so the production HTTPS origin does not block it as mixed content.
// Playwright fulfils these requests locally; no external adapter is contacted.
const ADAPTER='https://adapter.test/api/easy-connect';

function baseProjection(overrides={}) {
  return {
    id:'projection-test',
    documentType:'easyfile-projection',
    partitionKey:'link:example.myshopify.com',
    sourceLinkId:'link-test',
    source:{provider:'shopify',tenant:'example.myshopify.com',entityType:'customer',id:'gid://shopify/Customer/42'},
    status:'claimed',
    claim:{sessionId:SESSION_ID,claimedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+15*60*1000).toISOString()},
    createdAt:new Date().toISOString(),
    updatedAt:new Date().toISOString(),
    ...overrides
  };
}

async function prepare(page, projection, {claimStatus=200, completeStatus=200}={}) {
  await page.addInitScript(({projection,sessionId,ticket,adapter})=>{
    sessionStorage.setItem('easy.connect.sync.session',sessionId);
    sessionStorage.setItem('easy.connect.sync.ticket',ticket);
    sessionStorage.setItem('easy.connect.sync.base',adapter);
    sessionStorage.setItem('easy.connect.pendingProjection',JSON.stringify({projection,adapterBase:adapter}));
  },{projection,sessionId:SESSION_ID,ticket:TICKET,adapter:ADAPTER});

  await page.route(ADAPTER+'/**',async route=>{
    const url=new URL(route.request().url());
    const headers={
      'content-type':'application/json',
      'access-control-allow-origin':'*',
      'access-control-allow-headers':'content-type,x-easyfile-session-id,x-easyfile-sync-ticket'
    };
    if(url.pathname.endsWith('/projections/claim')){
      await route.fulfill({
        status:claimStatus,
        headers,
        body:JSON.stringify(claimStatus===200?{claimed:true,projection:{
          ...projection,
          status:'claimed',
          claim:{sessionId:SESSION_ID,claimedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+15*60*1000).toISOString()}
        }}:{error:'request_error',message:'Projection is currently claimed by another session'})
      });
      return;
    }
    if(url.pathname.endsWith('/projections/complete')){
      await route.fulfill({
        status:completeStatus,
        headers,
        body:JSON.stringify(completeStatus===200?{completed:true,projection:{...projection,status:'completed'}}:{error:'adapter_error',message:'simulated acknowledgement failure'})
      });
      return;
    }
    if(url.pathname.endsWith('/projections/release')){
      await route.fulfill({status:200,headers,body:JSON.stringify({released:true,projection:{...projection,status:'ready'}})});
      return;
    }
    await route.fulfill({status:404,headers,body:JSON.stringify({error:'not_found'})});
  });

  page.on('dialog',dialog=>dialog.accept());
}

test('Shopify order import preserves native tax and shipping calculations',async({page})=>{
  const projection=baseProjection({
    projectionType:'sales-order',
    source:{provider:'shopify',tenant:'example.myshopify.com',entityType:'order',id:'gid://shopify/Order/1001'},
    data:{
      externalOrderId:'gid://shopify/Order/1001',
      orderNumber:'#1001',
      customerEmail:'buyer@example.test',
      currency:'ZAR',
      subtotal:'100.00',
      tax:'15.00',
      shipping:'10.00',
      total:'125.00',
      financialStatus:'paid',
      fulfilmentStatus:'unfulfilled',
      items:[{sku:'SKU-1',title:'Widget',quantity:1,price:'100.00',totalDiscount:'0'}]
    }
  });
  await prepare(page,projection);
  await page.goto('/easy-sales-order.html?easyConnectProjection='+encodeURIComponent(projection.id));
  await expect(page).toHaveURL(/\/easy-sales-order\.html$/);
  await expect(page.locator('#orderNumber')).toHaveValue('#1001');
  await expect(page.locator('#shipping')).toHaveValue('10');
  await expect(page.locator('#defaultVat')).toHaveValue('15');
  await expect(page.locator('#tGrand')).toContainText('R125.00');

  const record=await page.evaluate(()=>JSON.parse(localStorage.getItem('easy.salesorder.draft.v3')));
  expect(Number(record.fields.shipping)).toBe(10);
  expect(Number(record.fields.defaultVat)).toBe(15);
  expect(Number(record.items[0].vat)).toBe(15);
});

test('inventory projection allocates unique SKUs to sibling variants',async({page})=>{
  const projection=baseProjection({
    projectionType:'inventory-item',
    source:{provider:'shopify',tenant:'example.myshopify.com',entityType:'product',id:'gid://shopify/Product/777'},
    data:{
      externalProductId:'gid://shopify/Product/777',
      title:'Shirt',
      handle:'shirt',
      productType:'Apparel',
      vendor:'Demo',
      status:'active',
      variants:[
        {id:'gid://shopify/ProductVariant/1',sku:'',title:'Small',price:'100',inventoryQuantity:5},
        {id:'gid://shopify/ProductVariant/2',sku:'',title:'Large',price:'110',inventoryQuantity:6}
      ]
    }
  });
  await prepare(page,projection);
  await page.goto('/easy-inventory.html?easyConnectProjection='+encodeURIComponent(projection.id));
  await expect(page).toHaveURL(/\/easy-inventory\.html$/);

  const imported=await page.evaluate(id=>JSON.parse(localStorage.getItem('easy.inventory.v2')).filter(row=>row.easyConnectProjectionId===id),projection.id);
  expect(imported).toHaveLength(2);
  expect(new Set(imported.map(row=>row.sku)).size).toBe(2);
  expect(imported.map(row=>row.sku)).toEqual(['SHIRT-1','SHIRT-2']);
});

test('lost projection lease aborts before any local CRM write',async({page})=>{
  const projection=baseProjection({
    projectionType:'crm-contact',
    data:{externalCustomerId:'gid://shopify/Customer/42',displayName:'Ada Lovelace',firstName:'Ada',lastName:'Lovelace',email:'ada@example.test',phone:''}
  });
  await prepare(page,projection,{claimStatus:409});
  await page.goto('/easy-crm.html?easyConnectProjection='+encodeURIComponent(projection.id));
  await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('easy.crm.v2')||'[]').length)).toBe(0);
});

test('failed completion reloads module state without erasing imported CRM record',async({page})=>{
  const projection=baseProjection({
    projectionType:'crm-contact',
    data:{externalCustomerId:'gid://shopify/Customer/42',displayName:'Ada Lovelace',firstName:'Ada',lastName:'Lovelace',email:'ada@example.test',phone:''}
  });
  await prepare(page,projection,{completeStatus:500});
  await page.goto('/easy-crm.html?easyConnectProjection='+encodeURIComponent(projection.id));
  await expect(page).toHaveURL(/\/easy-crm\.html$/);

  await expect.poll(()=>page.evaluate(id=>JSON.parse(localStorage.getItem('easy.crm.v2')||'[]').some(row=>row.easyConnectProjectionId===id),projection.id)).toBe(true);

  await page.getByRole('button',{name:'Add Contact',exact:true}).click();
  await page.locator('#fName').fill('Second Contact');
  await page.locator('#btnSave').evaluate(button=>button.click());

  const contacts=await page.evaluate(()=>JSON.parse(localStorage.getItem('easy.crm.v2')||'[]'));
  expect(contacts.some(row=>row.easyConnectProjectionId==='projection-test')).toBe(true);
  expect(contacts.some(row=>row.name==='Second Contact')).toBe(true);
  const pending=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('easy.connect.pendingProjection')||'null'));
  expect(pending?.projection?.id).toBe(projection.id);
});


test('Sales Order preserves Easy Connect identity through ordinary history saves',async({page})=>{
  const projection=baseProjection({
    projectionType:'sales-order',
    source:{provider:'shopify',tenant:'example.myshopify.com',entityType:'order',id:'gid://shopify/Order/2002'},
    data:{
      externalOrderId:'gid://shopify/Order/2002',
      orderNumber:'#2002',
      customerEmail:'buyer@example.test',
      currency:'ZAR',
      subtotal:'100.00',
      tax:'15.00',
      shipping:'0.00',
      total:'115.00',
      financialStatus:'paid',
      fulfilmentStatus:'unfulfilled',
      items:[{sku:'SKU-2',title:'Widget',quantity:1,price:'100.00',totalDiscount:'0'}]
    }
  });
  await prepare(page,projection,{completeStatus:500});
  await page.goto('/easy-sales-order.html?easyConnectProjection='+encodeURIComponent(projection.id));
  await expect(page).toHaveURL(/\/easy-sales-order\.html$/);

  await expect.poll(()=>page.evaluate(id=>{
    const draft=JSON.parse(localStorage.getItem('easy.salesorder.draft.v3')||'null');
    return draft?.easyConnectProjectionId===id;
  },projection.id)).toBe(true);

  await page.locator('#notes').fill('Edited after Easy Connect import');
  await page.locator('#btnSaveHistory').evaluate(button=>button.click());

  const saved=await page.evaluate(id=>{
    const history=JSON.parse(localStorage.getItem('easy.salesorder.history.v3')||'[]');
    return history.find(row=>row.fields?.orderNumber==='#2002');
  },projection.id);
  expect(saved.easyConnectProjectionId).toBe(projection.id);
  expect(saved.easyConnectSource?.id).toBe('gid://shopify/Order/2002');
});

test('unsupported Shopify currency is rejected before creating a local Sales Order',async({page})=>{
  const projection=baseProjection({
    projectionType:'sales-order',
    source:{provider:'shopify',tenant:'example.myshopify.com',entityType:'order',id:'gid://shopify/Order/3003'},
    data:{
      externalOrderId:'gid://shopify/Order/3003',
      orderNumber:'#3003',
      customerEmail:'buyer@example.test',
      currency:'CAD',
      subtotal:'100.00',
      tax:'13.00',
      shipping:'0.00',
      total:'113.00',
      financialStatus:'paid',
      fulfilmentStatus:'unfulfilled',
      items:[{sku:'SKU-CAD',title:'Canadian Widget',quantity:1,price:'100.00',totalDiscount:'0'}]
    }
  });
  await prepare(page,projection);
  await page.goto('/easy-sales-order.html?easyConnectProjection='+encodeURIComponent(projection.id));

  await expect.poll(()=>page.evaluate(id=>{
    const history=JSON.parse(localStorage.getItem('easy.salesorder.history.v3')||'[]');
    const draft=JSON.parse(localStorage.getItem('easy.salesorder.draft.v3')||'null');
    return history.some(row=>row.easyConnectProjectionId===id)||draft?.easyConnectProjectionId===id;
  },projection.id)).toBe(false);
});
