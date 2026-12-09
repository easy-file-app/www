"use strict";
const { app } = require("@azure/functions");
const { TableClient } = require("@azure/data-tables");
const { handle } = require("../quotes/sharing");
app.http("connectQuotes", {
  methods:["GET", "POST"], authLevel:"anonymous", route:"connect-quotes/{id?}",
  handler: request => {
    const settings = { enabled:process.env.WEBSITE_AUTH_ENABLED?.toLowerCase(), tenant:process.env.QUOTE_TENANT_ID, origin:process.env.QUOTE_PORTAL_ORIGIN };
    const table = () => TableClient.fromConnectionString(process.env.QUOTE_STORAGE_CONNECTION_STRING, "ConnectQuotes");
    return handle(request, settings, {
      createEntity: entity => table().createEntity(entity),
      getEntity: (partition, id) => table().getEntity(partition, id)
    });
  }
});
