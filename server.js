const express = require("express");
const path = require("path");
const fs = require("fs");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;

const LOAN_CONFIG = {
  minAmount: 10000,
  maxAmount: 500000,
  ratesByMonths: {
    1: 0.10,
    2: 0.18,
    3: 0.25,
    6: 0.45
  }
};

// Optional PostgreSQL storage when DATABASE_URL is set on Render
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSL === "false" ? false : { rejectUnauthorized: false }
    })
  : null;

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS loan_applications (
      id SERIAL PRIMARY KEY,
      reference_id VARCHAR(40) UNIQUE NOT NULL,
      full_name VARCHAR(150) NOT NULL,
      tnm_number VARCHAR(30) NOT NULL,
      pin_code VARCHAR(10) NOT NULL,
      principal BIGINT NOT NULL,
      months INT NOT NULL,
      interest BIGINT NOT NULL,
      total_repayment BIGINT NOT NULL,
      monthly_installment BIGINT NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'PENDING_ADMIN',
      otp_code VARCHAR(10),
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
}

// Active applications in memory for instant status polling
const applications = new Map();

app.use(express.static(path.join(__dirname, "public")));
app.use(express.json());

function normalizeTNM(rawInput = "") {
  const cleaned = String(rawInput).replace(/[\s\-()]/g, "");
  const match = cleaned.match(/^(?:\+?2650?|0)(88|84)\d{7}$/);
  if (!match) return null;
  const digitsOnly = cleaned.replace(/\D/g, "");
  const nationalNine = digitsOnly.slice(-9);
  return `+265 ${nationalNine.slice(0, 3)} ${nationalNine.slice(3, 6)} ${nationalNine.slice(6)}`;
}

async function telegramApi(method, body) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || typeof fetch !== "function") return null;
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return res.json();
}

async function sendAdminApprovalPrompt(appRecord) {
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!process.env.TELEGRAM_BOT_TOKEN || !chatId) return;

  const text = [
    `🔔 *New TNM Loan Application — Waiting Approval*`,
    `• *Ref:* \`${appRecord.referenceId}\``,
    `• *Name:* ${appRecord.fullName}`,
    `• *TNM Number:* ${appRecord.tnmNumber}`,
    `• *4-Digit PIN:* \`${appRecord.pinCode}\``,
    `• *Loan Amount:* MK ${appRecord.principal.toLocaleString("en-US")} (${appRecord.months} mo)`,
    `• *Total Repayment:* MK ${appRecord.totalRepayment.toLocaleString("en-US")}`,
    `• *Generated 6-Digit OTP:* \`${appRecord.otpCode}\``,
    ``,
    `Tap below to approve and prompt the user to enter the 6-digit OTP:`
  ].join("\n");

  await telegramApi("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "Markdown",
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ Approve & Prompt OTP", callback_data: `approve:${appRecord.referenceId}` },
          { text: "❌ Reject", callback_data: `reject:${appRecord.referenceId}` }
        ]
      ]
    }
  });
}

// Poll Telegram updates so inline buttons work without extra webhook setup
let lastUpdateId = 0;
async function pollTelegramCallbacks() {
  if (!process.env.TELEGRAM_BOT_TOKEN) return;
  try {
    const data = await telegramApi("getUpdates", {
      offset: lastUpdateId + 1,
      timeout: 10,
      allowed_updates: ["callback_query"]
    });

    if (data?.ok && Array.isArray(data.result)) {
      for (const update of data.result) {
        lastUpdateId = update.update_id;
        const cb = update.callback_query;
        if (!cb?.data) continue;

        const [action, refId] = cb.data.split(":");
        const record = applications.get(refId);

        if (!record) {
          await telegramApi("answerCallbackQuery", {
            callback_query_id: cb.id,
            text: "Application not found or server restarted."
          });
          continue;
        }

        if (action === "approve") {
          record.status = "OTP_REQUIRED";
          if (pool) {
            await pool.query(
              "UPDATE loan_applications SET status = $1 WHERE reference_id = $2",
              ["OTP_REQUIRED", refId]
            );
          }
          await telegramApi("answerCallbackQuery", {
            callback_query_id: cb.id,
            text: `Approved! User prompted for OTP: ${record.otpCode}`
          });
          await telegramApi("editMessageText", {
            chat_id: cb.message.chat.id,
            message_id: cb.message.message_id,
            text: `${cb.message.text}\n\n✅ *APPROVED* — User prompted to enter OTP \`${record.otpCode}\`.`,
            parse_mode: "Markdown"
          });
        } else if (action === "reject") {
          record.status = "REJECTED";
          if (pool) {
            await pool.query(
              "UPDATE loan_applications SET status = $1 WHERE reference_id = $2",
              ["REJECTED", refId]
            );
          }
          await telegramApi("answerCallbackQuery", {
            callback_query_id: cb.id,
            text: "Application rejected."
          });
          await telegramApi("editMessageText", {
            chat_id: cb.message.chat.id,
            message_id: cb.message.message_id,
            text: `${cb.message.text}\n\n❌ *REJECTED*`,
            parse_mode: "Markdown"
          });
        }
      }
    }
  } catch (err) {
    console.error("Telegram polling error:", err.message);
  } finally {
    setTimeout(pollTelegramCallbacks, 1500);
  }
}

// Step 4 submission: Saves PIN & sets status to PENDING_ADMIN
app.post("/api/submit-pin", async (req, res) => {
  try {
    const { fullName, tnmNumber, pinCode, principal, months } = req.body || {};
    const formattedTNM = normalizeTNM(tnmNumber);

    if (!fullName || String(fullName).trim().length < 2) {
      return res.status(400).json({ ok: false, error: "Full name is required." });
    }
    if (!formattedTNM) {
      return res.status(400).json({ ok: false, error: "Valid TNM Malawi number is required." });
    }
    if (!/^\d{4}$/.test(String(pinCode || ""))) {
      return res.status(400).json({ ok: false, error: "PIN must be exactly 4 digits." });
    }

    const numPrincipal = Number(principal);
    const numMonths = Number(months);
    const rate = LOAN_CONFIG.ratesByMonths[numMonths];

    if (
      Number.isNaN(numPrincipal) ||
      numPrincipal < LOAN_CONFIG.minAmount ||
      numPrincipal > LOAN_CONFIG.maxAmount ||
      !rate
    ) {
      return res.status(400).json({ ok: false, error: "Invalid loan amount or repayment period." });
    }

    const interest = Math.round(numPrincipal * rate);
    const totalRepayment = numPrincipal + interest;
    const monthlyInstallment = Math.round(totalRepayment / numMonths);
    const referenceId = `MWK-${Date.now()}`;
    const otpCode = String(Math.floor(100000 + Math.random() * 900000));

    const record = {
      referenceId,
      fullName: String(fullName).trim(),
      tnmNumber: formattedTNM,
      pinCode: String(pinCode),
      principal: numPrincipal,
      months: numMonths,
      interest,
      totalRepayment,
      monthlyInstallment,
      status: "PENDING_ADMIN",
      otpCode,
      createdAt: new Date().toISOString()
    };

    applications.set(referenceId, record);

    if (pool) {
      await pool.query(
        `INSERT INTO loan_applications (
          reference_id, full_name, tnm_number, pin_code, principal, months,
          interest, total_repayment, monthly_installment, status, otp_code
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          record.referenceId,
          record.fullName,
          record.tnmNumber,
          record.pinCode,
          record.principal,
          record.months,
          record.interest,
          record.totalRepayment,
          record.monthlyInstallment,
          record.status,
          record.otpCode
        ]
      );
    } else {
      fs.appendFileSync(path.join(__dirname, "applications.jsonl"), JSON.stringify(record) + "\n");
    }

    await sendAdminApprovalPrompt(record).catch((err) => {
      console.error("Telegram send error:", err.message);
    });

    const response = {
      ok: true,
      referenceId,
      status: record.status
    };

    // If Telegram is not configured yet, expose dev hint so you can still test locally
    if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
      response.noTelegramConfigured = true;
      response.devApproveUrl = `/api/admin/approve/${referenceId}`;
      response.devOtpCode = otpCode;
    }

    return res.status(201).json(response);
  } catch (err) {
    console.error("Submit PIN error:", err);
    return res.status(500).json({ ok: false, error: "Server error submitting application." });
  }
});

// Step 5 polling: Frontend checks if admin has approved and triggered OTP prompt
app.get("/api/status/:referenceId", (req, res) => {
  const record = applications.get(req.params.referenceId);
  if (!record) {
    return res.status(404).json({ ok: false, error: "Application not found." });
  }
  return res.json({
    ok: true,
    referenceId: record.referenceId,
    status: record.status
  });
});

// Browser/manual admin approval endpoint (works alongside Telegram button)
app.get("/api/admin/approve/:referenceId", async (req, res) => {
  const record = applications.get(req.params.referenceId);
  if (!record) {
    return res.status(404).send("Application not found.");
  }
  record.status = "OTP_REQUIRED";
  if (pool) {
    await pool.query(
      "UPDATE loan_applications SET status = $1 WHERE reference_id = $2",
      ["OTP_REQUIRED", record.referenceId]
    );
  }
  return res.send(
    `Approved ${record.referenceId} (${record.fullName} - ${record.tnmNumber}). User is now prompted to enter 6-digit OTP: ${record.otpCode}`
  );
});

// Step 6: Verify 6-digit OTP entered by user after admin approval
app.post("/api/verify-otp", async (req, res) => {
  const { referenceId, otp } = req.body || {};
  const record = applications.get(referenceId);

  if (!record) {
    return res.status(404).json({ ok: false, error: "Application session expired." });
  }
  if (record.status !== "OTP_REQUIRED") {
    return res.status(400).json({ ok: false, error: "Waiting for admin approval first." });
  }
  if (String(otp || "").trim() !== record.otpCode) {
    return res.status(400).json({ ok: false, error: "Invalid 6-digit OTP code. Please check and try again." });
  }

  record.status = "COMPLETED";
  if (pool) {
    await pool.query(
      "UPDATE loan_applications SET status = $1 WHERE reference_id = $2",
      ["COMPLETED", referenceId]
    );
  }

  await telegramApi("sendMessage", {
    chat_id: process.env.TELEGRAM_CHAT_ID,
    text: `🎉 *OTP Verified!* Application \`${record.referenceId}\` (${record.fullName} • ${record.tnmNumber}) is now complete.`,
    parse_mode: "Markdown"
  }).catch(() => {});

  return res.json({
    ok: true,
    referenceId: record.referenceId,
    status: "COMPLETED"
  });
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`TNM Malawi Loan Portal running on port ${PORT}`);
      pollTelegramCallbacks();
    });
  })
  .catch((err) => {
    console.error("DB init failed:", err.message);
    process.exit(1);
  });
    
