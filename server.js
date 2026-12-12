require("dotenv").config();
const express = require("express");
const { Pool } = require("pg");
const crypto = require("crypto");
const path = require("path");

const app = express();
app.use(express.json({ limit: "15mb" }));
const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = process.env.NEON_DATABASE_URL || "";
if (!DATABASE_URL) console.warn("NEON_DATABASE_URL is missing. Database endpoints will report not configured.");
const pool = DATABASE_URL ? new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000
}) : null;

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pos_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      state JSONB NOT NULL,
      revision BIGINT NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS mpesa_payments (
      id UUID PRIMARY KEY,
      phone TEXT NOT NULL,
      amount INTEGER NOT NULL,
      account_reference TEXT NOT NULL,
      checkout_request_id TEXT UNIQUE,
      merchant_request_id TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      result_code TEXT,
      result_description TEXT,
      receipt_number TEXT,
      callback_payload JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS mpesa_payments_created_at_idx ON mpesa_payments(created_at DESC);
  `);
}
const requireDb = (req,res,next) => {
  if (!pool) return res.status(503).json({error:"Database not configured. Set NEON_DATABASE_URL in .env and restart."});
  next();
};
app.get("/api/health", async (req,res) => {
  try {
    if (!pool) return res.status(503).json({ok:false,database:"not-configured"});
    await pool.query("SELECT 1");
    res.json({ok:true,database:"connected",darajaConfigured:!!(process.env.DARAJA_CONSUMER_KEY && process.env.DARAJA_CONSUMER_SECRET && process.env.DARAJA_SHORTCODE && process.env.DARAJA_PASSKEY)});
  } catch(e) { res.status(503).json({ok:false,error:"Database connection failed"}); }
});
app.get("/api/state", requireDb, async (req,res) => {
  try {
    const q = await pool.query("SELECT state, revision FROM pos_state WHERE id=1");
    if (!q.rowCount) return res.json({state:null,revision:0});
    res.json({state:q.rows[0].state,revision:Number(q.rows[0].revision)});
  } catch(e) { console.error(e); res.status(500).json({error:"Could not load cloud state"}); }
});
app.put("/api/state", requireDb, async (req,res) => {
  const state = req.body && req.body.state;
  const expected = Number(req.body && req.body.expectedRevision);
  if (!state || typeof state !== "object" || Array.isArray(state) || !Number.isInteger(expected) || expected < 0)
    return res.status(400).json({error:"Invalid state or revision"});
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (expected === 0) {
      const ins = await client.query(
        "INSERT INTO pos_state(id,state,revision) VALUES(1,$1::jsonb,1) ON CONFLICT(id) DO NOTHING RETURNING revision",
        [JSON.stringify(state)]
      );
      if (ins.rowCount) {
        await client.query("COMMIT");
        return res.json({ok:true,revision:1});
      }
    }
    const upd = await client.query(
      "UPDATE pos_state SET state=$1::jsonb, revision=revision+1, updated_at=NOW() WHERE id=1 AND revision=$2 RETURNING revision",
      [JSON.stringify(state), expected]
    );
    if (!upd.rowCount) {
      await client.query("ROLLBACK");
      const cur = await pool.query("SELECT revision FROM pos_state WHERE id=1");
      return res.status(409).json({error:"Cloud revision conflict",currentRevision:cur.rowCount?Number(cur.rows[0].revision):0});
    }
    await client.query("COMMIT");
    res.json({ok:true,revision:Number(upd.rows[0].revision)});
  } catch(e) {
    await client.query("ROLLBACK").catch(()=>{});
    console.error(e); res.status(500).json({error:"Cloud save failed"});
  } finally { client.release(); }
});

function normalisePhone(raw) {
  let p=String(raw||"").replace(/[^\d+]/g,"");
  if (p.startsWith("+")) p=p.slice(1);
  if (p.startsWith("0")) p="254"+p.slice(1);
  if (p.length===9 && /^[17]/.test(p)) p="254"+p;
  if (!/^254[17]\d{8}$/.test(p)) throw new Error("Enter a valid Kenyan Safaricom mobile number, e.g. 0712345678.");
  return p;
}
async function getAccessToken() {
  const key=process.env.DARAJA_CONSUMER_KEY, secret=process.env.DARAJA_CONSUMER_SECRET;
  if (!key || !secret) throw new Error("Daraja Consumer Key and Consumer Secret are missing from .env.");
  const base=process.env.DARAJA_ENV==="production"?"https://api.safaricom.co.ke":"https://sandbox.safaricom.co.ke";
  const auth=Buffer.from(`${key}:${secret}`).toString("base64");
  const r=await fetch(`${base}/oauth/v1/generate?grant_type=client_credentials`,{headers:{Authorization:`Basic ${auth}`}});
  const x=await r.json();
  if (!r.ok || !x.access_token) throw new Error(x.errorMessage || "Daraja OAuth authentication failed.");
  return {token:x.access_token,base};
}
app.post("/api/mpesa/stk-push", requireDb, async (req,res) => {
  let id=crypto.randomUUID();
  try {
    const phone=normalisePhone(req.body.phone);
    const amount=Number(req.body.amount);
    if (!Number.isInteger(amount) || amount<1 || amount>250000) return res.status(400).json({error:"STK amount must be a whole KES amount from 1 to 250,000."});
    const shortcode=process.env.DARAJA_SHORTCODE, passkey=process.env.DARAJA_PASSKEY;
    const callback=process.env.DARAJA_CALLBACK_URL, callbackToken=process.env.DARAJA_CALLBACK_TOKEN;
    if (!shortcode || !passkey) throw new Error("Daraja Shortcode and Passkey are missing from .env.");
    if (!callback || !callbackToken || !callback.includes(`/api/daraja/callback/${callbackToken}`))
      throw new Error("Set DARAJA_CALLBACK_URL to your public HTTPS tunnel URL ending /api/daraja/callback/<CALLBACK_TOKEN>.");
    await pool.query("INSERT INTO mpesa_payments(id,phone,amount,account_reference,status) VALUES($1,$2,$3,$4,'PENDING')",[id,phone,amount,String(req.body.accountReference||"YoHBIZZ").slice(0,12)]);
    const {token,base}=await getAccessToken();
    const now=new Date();
    const timestamp=now.getFullYear()+String(now.getMonth()+1).padStart(2,"0")+String(now.getDate()).padStart(2,"0")+String(now.getHours()).padStart(2,"0")+String(now.getMinutes()).padStart(2,"0")+String(now.getSeconds()).padStart(2,"0");
    const password=Buffer.from(`${shortcode}${passkey}${timestamp}`).toString("base64");
    const payload={
      BusinessShortCode:shortcode,Password:password,Timestamp:timestamp,
      TransactionType:process.env.DARAJA_TRANSACTION_TYPE||"CustomerPayBillOnline",
      Amount:amount,PartyA:phone,PartyB:shortcode,PhoneNumber:phone,
      CallBackURL:callback,AccountReference:String(req.body.accountReference||"YoHBIZZ").slice(0,12),
      TransactionDesc:String(req.body.transactionDesc||"POS payment").slice(0,13)
    };
    const r=await fetch(`${base}/mpesa/stkpush/v1/processrequest`,{
      method:"POST",headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json"},body:JSON.stringify(payload)
    });
    const x=await r.json();
    if (!r.ok || x.ResponseCode!=="0") {
      await pool.query("UPDATE mpesa_payments SET status='FAILED',result_description=$2,updated_at=NOW() WHERE id=$1",[id,x.errorMessage||x.ResponseDescription||"STK request rejected"]);
      return res.status(502).json({error:x.errorMessage||x.ResponseDescription||"Safaricom rejected the STK request."});
    }
    await pool.query("UPDATE mpesa_payments SET checkout_request_id=$2,merchant_request_id=$3,updated_at=NOW() WHERE id=$1",[id,x.CheckoutRequestID,x.MerchantRequestID]);
    res.json({ok:true,paymentId:id,message:x.CustomerMessage||"STK request sent"});
  } catch(e) {
    console.error(e);
    await pool.query("UPDATE mpesa_payments SET status='FAILED',result_description=$2,updated_at=NOW() WHERE id=$1",[id,String(e.message||e)]).catch(()=>{});
    res.status(400).json({error:e.message||"STK request failed"});
  }
});
app.get("/api/mpesa/status/:id", requireDb, async (req,res) => {
  try {
    const q=await pool.query("SELECT status,result_description AS description,receipt_number AS \"receiptNumber\" FROM mpesa_payments WHERE id=$1",[req.params.id]);
    if (!q.rowCount) return res.status(404).json({error:"Payment not found"});
    res.json(q.rows[0]);
  } catch(e) { res.status(500).json({error:"Could not check payment status"}); }
});
app.post("/api/daraja/callback/:token", requireDb, async (req,res) => {
  if (!process.env.DARAJA_CALLBACK_TOKEN || req.params.token!==process.env.DARAJA_CALLBACK_TOKEN)
    return res.status(404).json({ResultCode:1,ResultDesc:"Not found"});
  try {
    const cb=req.body?.Body?.stkCallback;
    if (!cb?.CheckoutRequestID) return res.json({ResultCode:0,ResultDesc:"Callback received"});
    const resultCode=String(cb.ResultCode);
    const items=cb.CallbackMetadata?.Item||[];
    const meta={}; for(const item of items) if(item.Name) meta[item.Name]=item.Value;
    const receipt=meta.MpesaReceiptNumber?String(meta.MpesaReceiptNumber):null;
    const amount=meta.Amount==null?null:Number(meta.Amount);
    const phone=meta.PhoneNumber==null?null:String(meta.PhoneNumber);
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      const found=await client.query("SELECT id,amount,phone FROM mpesa_payments WHERE checkout_request_id=$1 FOR UPDATE",[cb.CheckoutRequestID]);
      if (found.rowCount) {
        const p=found.rows[0];
        const matches=Number(p.amount)===amount && p.phone===phone;
        const status=resultCode==="0"&&matches&&receipt?"SUCCESS":resultCode==="0"?"FAILED":"FAILED";
        const desc=resultCode==="0"?(matches?"Payment confirmed":"Callback amount/phone did not match request"):(cb.ResultDesc||"Payment failed");
        await client.query("UPDATE mpesa_payments SET status=$2,result_code=$3,result_description=$4,receipt_number=$5,callback_payload=$6::jsonb,updated_at=NOW() WHERE id=$1",
          [p.id,status,resultCode,desc,receipt,JSON.stringify(req.body)]);
      }
      await client.query("COMMIT");
    } catch(e) { await client.query("ROLLBACK").catch(()=>{}); throw e; }
    finally { client.release(); }
    res.json({ResultCode:0,ResultDesc:"Callback processed"});
  } catch(e) { console.error(e); res.status(500).json({ResultCode:1,ResultDesc:"Callback processing error"}); }
});

app.use(express.static(path.join(__dirname,"public")));
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
initDb().then(()=>app.listen(PORT,"0.0.0.0",()=>console.log(`YoHBIZZ v3.9 running at http://localhost:${PORT}`)))
  .catch(e=>{console.error("Database initialisation failed:",e.message);process.exit(1)});
