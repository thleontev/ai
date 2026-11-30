import test from "node:test";
import assert from "node:assert/strict";
import {createWebmasterClient} from "./webmaster.mjs";
const hostId = "https:example.org:443";
function fixture(overrides = {}) {
  const calls = [];
  const client = createWebmasterClient({token:"test-secret",hostId,fetchImpl:async (url,opts)=>{
    calls.push({url,opts});
    if (url.endsWith("/user")) return Response.json({user_id:123});
    if (url.endsWith("/hosts")) return Response.json({hosts:[{host_id:hostId,verified:true,ascii_host_url:"https://example.org/"},{host_id:"https:other.example:443",verified:true}]});
    if (url.endsWith("/query-analytics/list")) return Response.json({count:3,text_indicator_to_statistics:[{text_indicator:{type:"QUERY",value:"sample"},statistics:[]}]});
    return Response.json({ok:true});
  },...overrides});
  return {client,calls};
}
test("verified scope, correct POST payload and pagination, no other hosts exposed", async()=>{
  const {client,calls} = fixture();
  const status = await client.status();
  assert.equal(status.host_id,hostId);
  assert.equal(JSON.stringify(status).includes("other.example"),false);
  const result = await client.analytics({region_ids:[1],limit:1});
  assert.equal(result.next_offset,1);
  assert.equal(calls.length,3);
  const {url,opts} = calls[2];
  assert.equal(url,"https://api.webmaster.yandex.net/v4/user/123/hosts/"+encodeURIComponent(hostId)+"/query-analytics/list");
  assert.equal(opts.method,"POST");
  assert.equal(opts.redirect,"error");
  assert.equal(opts.headers.Authorization,"OAuth test-secret");
  assert.deepEqual(JSON.parse(opts.body),{text_indicator:"QUERY",device_type_indicator:"ALL",search_location:"WEB_LOCATION",offset:0,limit:1,region_ids:[1]});
  await client.summary();
  assert.equal(calls[3].opts.method,"GET");
});
test("unconfigured and invalid inputs fail before network",async()=>{
  const {client,calls}=fixture({token:"{env:WEBMASTER_OAUTH_TOKEN}"});
  await assert.rejects(client.status(),/configure/);
  await assert.rejects(client.analytics({limit:51}),/invalid/);
  assert.equal(calls.length,0);
});
test("unverified host denied",async()=>{
  const {client}=fixture({fetchImpl:async url=>Response.json(url.endsWith("/user")?{user_id:1}:{hosts:[{host_id:hostId,verified:false}]})});
  await assert.rejects(client.summary(),/not verified/);
});
test("429 stops requests; raw error body never exposed",async()=>{
  let n=0;
  const {client}=fixture({fetchImpl:async()=>{n++;return new Response("test-secret",{status:429})}});
  await assert.rejects(client.status(),e=>/429/.test(e.message)&&!e.message.includes("test-secret"));
  await assert.rejects(client.status(),/paused/);
  assert.equal(n,1);
});
test("API empty page with remaining count is incomplete",async()=>{
  const {client}=fixture({fetchImpl:async url=>Response.json(url.endsWith("/user")?{user_id:1}:url.endsWith("/hosts")?{hosts:[{host_id:hostId,verified:true}]}:{count:2,text_indicator_to_statistics:[]})});
  const result=await client.analytics();
  assert.equal(result.incomplete,true);
  assert.equal(result.next_offset,null);
});
test("network errors sanitized",async()=>{
  const {client}=fixture({fetchImpl:async()=>{throw new Error("test-secret")}});
  await assert.rejects(client.status(),e=>/network/.test(e.message)&&!e.message.includes("test-secret"));
});
