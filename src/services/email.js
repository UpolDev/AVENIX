
require("../config/env");

const RESEND_ENDPOINT =
  process.env.RESEND_API_URL || "https://api.resend.com/emails";

function requiredEnv(name) {
  const value = String(process.env[name] || "").trim();

  if (!value) {
    const error = new Error(
      `Missing required email configuration: ${name}`
    );
    error.code = "EMAIL_CONFIG_MISSING";
    throw error;
  }

  return value;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

async function sendOtp(email, otp, purpose, intro) {
  const apiKey = requiredEnv("RESEND_API_KEY");
  const from = requiredEnv("RESEND_FROM");

  const recipient = String(email || "").trim();
  const code = String(otp || "");
  const brand = String(process.env.APP_NAME || "AVENIX").trim();

  const ttlMinutes = Math.max(
    1,
    Number(process.env.OTP_TTL_MINUTES || 10)
  );

  if (!recipient) {
    throw new Error("Recipient email is empty.");
  }

  if (!/^\d{6}$/.test(code)) {
    throw new Error("OTP must be exactly 6 digits.");
  }

  const safeBrand = escapeHtml(brand);
  const safePurpose = escapeHtml(purpose || "Verification");
  const safeIntro = escapeHtml(intro || "Use this code to continue.");
  const safeCode = escapeHtml(code);

  const payload = {
    from,
    to: [recipient],

    subject: `${brand} ${purpose || "verification"} code`,

    text:
      `${intro || "Use this code to continue."}\n\n` +
      `Your ${brand} code is ${code}. ` +
      `It expires in ${ttlMinutes} minutes. ` +
      `Never share this code with anyone.`,

    html: `
      <!doctype html>
      <html>
      <body style="margin:0;background:#090d18;font-family:Arial,sans-serif;color:#eaf0ff;padding:32px 12px">
        <div style="max-width:520px;margin:auto;background:#111a2c;border:1px solid #263653;border-radius:20px;padding:32px">

          <div style="font-size:13px;letter-spacing:4px;color:#8fa7d4;font-weight:bold">
            ${safeBrand.toUpperCase()}
          </div>

          <h1 style="font-size:25px;margin:22px 0 8px">
            ${safePurpose}
          </h1>

          <p style="color:#b8c5dc;line-height:1.6">
            ${safeIntro}
          </p>

          <div style="background:#1b2942;border:1px solid #344a70;border-radius:14px;text-align:center;padding:22px;margin:24px 0;font-size:36px;font-weight:800;letter-spacing:10px;color:#fff">
            ${safeCode}
          </div>

          <p style="color:#b8c5dc;line-height:1.6">
            This code expires in <b>${ttlMinutes} minutes</b>.
            Never share this code with anyone.
          </p>

          <p style="color:#7586a5;font-size:12px">
            If you did not request this code, ignore this email.
          </p>

        </div>
      </body>
      </html>
    `
  };

  let response;
  let result;

  try {
    response = await fetch(RESEND_ENDPOINT, {
      method: "POST",

      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },

      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });

    result = await response.json().catch(() => ({}));

  } catch (cause) {
    const error = new Error(
      `Email API request failed: ${cause.message}`
    );

    error.code =
      cause.name === "TimeoutError"
        ? "EMAIL_API_TIMEOUT"
        : "EMAIL_API_NETWORK_ERROR";

    error.cause = cause;

    console.error(
      "[EMAIL] Resend API network failure:",
      error.code,
      cause.message
    );

    throw error;
  }

  if (!response.ok || !result.id) {
    const detail = String(
      result.message ||
      result.name ||
      result.error ||
      "Email provider rejected the request"
    ).slice(0, 500);

    const error = new Error(
      `Email provider error (${response.status}): ${detail}`
    );

    error.code = "EMAIL_API_REJECTED";
    error.statusCode = response.status;

    console.error("[EMAIL] Resend API rejected email:", {
      status: response.status,
      providerMessage: detail
    });

    throw error;
  }

  console.log(
    `[EMAIL] Resend accepted email. id=${result.id}`
  );

  return { id: result.id };
}

function sendVerificationOtp(
  email,
  otp,
  purpose = "Verify your email",
  intro
) {
  return sendOtp(
    email,
    otp,
    purpose,
    intro || "Enter this code to verify your email address and continue."
  );
}

function sendLoginOtp(email, otp) {
  return sendOtp(
    email,
    otp,
    "Login verification",
    "Enter this code to complete signing in to your AVENIX account."
  );
}

module.exports = {
  sendVerificationOtp,
  sendLoginOtp
};
