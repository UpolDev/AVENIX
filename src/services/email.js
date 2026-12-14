// ==========================================
// AVENIX - BREVO EMAIL CONFIGURATION
// ==========================================

const BREVO_API_URL = "https://api.brevo.com/v3/smtp/email";

// Render Environment Variables or direct key
const BREVO_API_KEY = process.env.BREVO_API_KEY || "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";

// Brevo-te Verified Sender Email
const BREVO_FROM_EMAIL = process.env.BREVO_FROM_EMAIL || "uzzal.saha1974@gmail.com";

const BREVO_FROM_NAME = "AVENIX";
const APP_NAME = "AVENIX";
const OTP_TTL_MINUTES = 10;


// ==========================================
// HTML ESCAPE
// ==========================================

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}


// ==========================================
// BREVO CONFIG VALIDATION
// ==========================================

function getBrevoConfig() {
  if (!BREVO_API_KEY) {
    throw new Error("Brevo API Key is not configured. Please set BREVO_API_KEY in Render Environment Variables.");
  }

  if (!BREVO_FROM_EMAIL) {
    throw new Error("Brevo sender email is missing. Please set BREVO_FROM_EMAIL in Render Environment Variables.");
  }

  return {
    apiKey: BREVO_API_KEY,
    fromEmail: BREVO_FROM_EMAIL,
    fromName: BREVO_FROM_NAME
  };
}


// ==========================================
// SEND OTP EMAIL
// ==========================================

async function sendOtp(email, otp, purpose, intro) {
  // 🔥 Prints the 6-digit OTP code directly to your Render Logs!
  console.log("========================================");
  console.log(`>>> AVENIX OTP CODE for ${email}: ${otp} <<<`);
  console.log("========================================");

  const config = getBrevoConfig();

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Invalid recipient email address.");
  }

  if (!/^\d{6}$/.test(String(otp))) {
    throw new Error("OTP must contain exactly 6 digits.");
  }

  const brand = APP_NAME;
  const ttlMinutes = OTP_TTL_MINUTES;

  const safeBrand = escapeHtml(brand);
  const safePurpose = escapeHtml(purpose);
  const safeIntro = escapeHtml(intro);
  const safeOtp = escapeHtml(otp);

  const payload = {
    sender: {
      email: config.fromEmail,
      name: config.fromName
    },

    to: [
      { email }
    ],

    subject: `${brand} ${purpose} code`,

    textContent:
      `${intro}\n\n` +
      `Your ${brand} verification code is ${otp}. ` +
      `It expires in ${ttlMinutes} minutes. ` +
      "Never share this code with anyone.",

    htmlContent: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeBrand} Verification</title>
</head>

<body style="margin:0;background:#090d18;font-family:Arial,sans-serif;color:#eaf0ff;padding:32px 12px">

<div style="max-width:520px;margin:auto;background:#111a2c;border:1px solid #263653;border-radius:20px;padding:32px">

<div style="font-size:13px;letter-spacing:4px;color:#8fa7d4;font-weight:bold">
${safeBrand}
</div>

<h1 style="font-size:25px;margin:22px 0 8px">
${safePurpose}
</h1>

<p style="color:#b8c5dc;line-height:1.6">
${safeIntro}
</p>

<div style="background:#1b2942;border:1px solid #344a70;border-radius:14px;text-align:center;padding:22px;margin:24px 0;font-size:36px;font-weight:800;letter-spacing:10px;color:#fff">
${safeOtp}
</div>

<p style="color:#b8c5dc;line-height:1.6">
This code expires in <b>${ttlMinutes} minutes</b>.
Never share it with anyone.
</p>

<p style="color:#7586a5;font-size:12px">
If you did not request this code, you can safely ignore this email.
</p>

</div>
</body>
</html>`
  };

  let response;

  try {
    response = await fetch(BREVO_API_URL, {
      method: "POST",

      headers: {
        "accept": "application/json",
        "api-key": config.apiKey,
        "content-type": "application/json"
      },

      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });

  } catch (error) {
    console.error("[BREVO] Connection failed:", error.message);

    throw new Error(
      "Email provider is temporarily unreachable."
    );
  }

  const responseText = await response.text();

  let result = {};

  try {
    result = responseText ? JSON.parse(responseText) : {};
  } catch {
    result = {
      message: responseText.slice(0, 500)
    };
  }

  if (!response.ok) {
    console.error("[BREVO] Email rejected:", {
      status: response.status,
      code: result.code,
      message: result.message
    });

    throw new Error(
      `Email delivery failed (status ${response.status}).`
    );
  }

  console.log("[BREVO] Email accepted:", {
    messageId: result.messageId || null
  });

  return result;
}


// ==========================================
// REGISTRATION OTP
// ==========================================

function sendVerificationOtp(
  email,
  otp,
  purpose = "Verify your email"
) {
  return sendOtp(
    email,
    otp,
    purpose,
    "Enter this code to finish creating your AVENIX account."
  );
}


// ==========================================
// LOGIN OTP
// ==========================================

function sendLoginOtp(email, otp) {
  return sendOtp(
    email,
    otp,
    "Your login verification",
    "Enter this code to complete signing in to your AVENIX account."
  );
}


// ==========================================
// EXPORTS
// ==========================================

module.exports = {
  sendVerificationOtp,
  sendLoginOtp
};
