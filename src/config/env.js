
const fs = require("fs");
const path = require("path");

const configPath = process.env.ENV_CONFIG_PATH
  ? path.resolve(process.env.ENV_CONFIG_PATH)
  : path.resolve(process.cwd(), "env.json");

// Load env.json first.
// Existing Render / Docker / shell environment variables always win.
if (fs.existsSync(configPath)) {
  let parsed;

  try {
    parsed = JSON.parse(
      fs.readFileSync(configPath, "utf8")
    );
  } catch (error) {
    throw new Error(
      `Could not parse ${configPath}: ${error.message}`
    );
  }

  if (
    !parsed ||
    Array.isArray(parsed) ||
    typeof parsed !== "object"
  ) {
    throw new Error("env.json must contain a JSON object.");
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (
      key === "ENV_FILE_PRECEDENCE" ||
      value === null ||
      value === undefined
    ) {
      continue;
    }

    if (typeof value === "object") {
      throw new Error(
        `Invalid nested environment value: ${key}`
      );
    }

    if (process.env[key] === undefined) {
      process.env[key] = String(value);
    }
  }
}

const defaults = {
  APP_NAME: "AVENIX",
  PORT: "3000",
  NODE_ENV: "development",
  JWT_EXPIRES_IN: "7d",
  CLIENT_ORIGIN: "http://localhost:3000",

  SMTP_HOST: "smtp.gmail.com",
  SMTP_PORT: "465",
  SMTP_SECURE: "true",

  OTP_TTL_MINUTES: "10",
  OTP_MAX_ATTEMPTS: "5",
  OTP_RESEND_SECONDS: "60",

  RATE_LIMIT_WINDOW_MINUTES: "15",
  RATE_LIMIT_MAX_REQUESTS: "240",
  AUTH_RATE_LIMIT_MAX_REQUESTS: "25",

  MAX_JSON_BODY_SIZE: "128kb",
  LOG_LEVEL: "info"
};

for (const [key, value] of Object.entries(defaults)) {
  if (process.env[key] === undefined) {
    process.env[key] = value;
  }
}

module.exports = {
  configPath,
  appName: process.env.APP_NAME,
  isProduction: process.env.NODE_ENV === "production"
};
