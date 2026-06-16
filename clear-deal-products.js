// clear-deal-products.js
// Node.js 18+ (uses global fetch)
const fs = require("fs");
const path = require("path");
//
// Required env:
// - B24_WEBHOOK="https://company.bitrix24.ru/rest/1/xxxxxxxxxxxxxxxx/"
//
// Optional env:
// - TARGET_STAGE_IDS="C2:NEW"
// - REQUEST_TIMEOUT_MS="15000"
// - MAX_RETRIES="3"
// - RETRY_DELAY_MS="1200"
// - BETWEEN_REQUESTS_MS="200"
// - DEAL_ID="123"            // force single deal cleanup
// - DRY_RUN="1"              // no write, only logs
// - SKIP_IF_FIELD="UF_CRM_1781606718348"  // skip delete when field equals SKIP_IF_VALUE
// - SKIP_IF_VALUE="1"
// - KASPI_AMOUNT_FIELD="UF_CRM_1781609739752"  // backup sum, restores OPPORTUNITY after delete

loadEnvFile();

const B24_WEBHOOK = process.env.B24_WEBHOOK;
const TARGET_STAGE_IDS = (process.env.TARGET_STAGE_IDS || "PREPAYMENT_INVOICE")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const SKIP_IF_FIELD = process.env.SKIP_IF_FIELD || "UF_CRM_1781606718348";
const SKIP_IF_VALUE = process.env.SKIP_IF_VALUE || "1";
const KASPI_AMOUNT_FIELD =
  process.env.KASPI_AMOUNT_FIELD || "UF_CRM_1781609739752";
const DEAL_SELECT = [
  "ID",
  "TITLE",
  "STAGE_ID",
  "OPPORTUNITY",
  SKIP_IF_FIELD,
  KASPI_AMOUNT_FIELD,
];

const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 15000);
const MAX_RETRIES = Number(process.env.MAX_RETRIES || 3);
const RETRY_DELAY_MS = Number(process.env.RETRY_DELAY_MS || 1200);
const BETWEEN_REQUESTS_MS = Number(process.env.BETWEEN_REQUESTS_MS || 200);
const FORCE_DEAL_ID = process.env.DEAL_ID ? Number(process.env.DEAL_ID) : null;
const DRY_RUN = process.env.DRY_RUN === "1";

function loadEnvFile() {
  const envPath = path.join(process.cwd(), ".env");
  if (!fs.existsSync(envPath)) {
    return;
  }

  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const equalIndex = line.indexOf("=");
    if (equalIndex <= 0) {
      continue;
    }

    const key = line.slice(0, equalIndex).trim();
    let value = line.slice(equalIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shouldSkipDeal(deal) {
  const value = deal[SKIP_IF_FIELD];
  if (value === null || value === undefined || value === "") {
    return false;
  }
  return String(value) === SKIP_IF_VALUE;
}

function resolveKaspiAmount(deal) {
  const ufValue = deal[KASPI_AMOUNT_FIELD];
  if (ufValue !== null && ufValue !== undefined && String(ufValue).trim() !== "") {
    return String(ufValue).trim();
  }

  const opportunity = deal.OPPORTUNITY;
  if (
    opportunity !== null &&
    opportunity !== undefined &&
    String(opportunity).trim() !== ""
  ) {
    return String(opportunity).trim();
  }

  return null;
}

function assertConfig() {
  if (!B24_WEBHOOK) {
    throw new Error("B24_WEBHOOK is not set");
  }
  if (!B24_WEBHOOK.startsWith("http")) {
    throw new Error("B24_WEBHOOK must be a full URL");
  }
  if (FORCE_DEAL_ID !== null && Number.isNaN(FORCE_DEAL_ID)) {
    throw new Error("DEAL_ID must be a number");
  }
}

async function b24(method, params = {}) {
  const url = `${B24_WEBHOOK}${method}.json`;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
        signal: controller.signal,
      });
      clearTimeout(timer);

      const json = await response.json();
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      if (json.error) {
        const errorText = `${json.error}: ${json.error_description || ""}`.trim();
        const retriable =
          json.error.includes("QUERY_LIMIT_EXCEEDED") ||
          json.error.includes("TIMEOUT");

        if (retriable && attempt < MAX_RETRIES) {
          await sleep(RETRY_DELAY_MS * attempt);
          continue;
        }
        throw new Error(errorText);
      }
      return json.result;
    } catch (error) {
      clearTimeout(timer);
      if (attempt >= MAX_RETRIES) {
        throw error;
      }
      await sleep(RETRY_DELAY_MS * attempt);
    }
  }

  throw new Error("Unexpected REST loop exit");
}

async function clearDealProducts(deal) {
  const dealId = Number(deal.ID);
  const kaspiAmount = resolveKaspiAmount(deal);

  if (DRY_RUN) {
    log(
      `[DRY_RUN] Would clear products in deal ${dealId}, set ${SKIP_IF_FIELD}=${SKIP_IF_VALUE}` +
        (kaspiAmount
          ? `, restore OPPORTUNITY=${kaspiAmount} from ${KASPI_AMOUNT_FIELD}/OPPORTUNITY`
          : "")
    );
    return kaspiAmount;
  }

  await b24("crm.deal.productrows.set", { id: dealId, rows: [] });
  await sleep(BETWEEN_REQUESTS_MS);

  const fields = {
    [SKIP_IF_FIELD]: SKIP_IF_VALUE,
    IS_MANUAL_OPPORTUNITY: "Y",
  };

  if (kaspiAmount !== null) {
    fields.OPPORTUNITY = kaspiAmount;
    fields[KASPI_AMOUNT_FIELD] = kaspiAmount;
  }

  await b24("crm.deal.update", {
    id: dealId,
    fields,
  });
  await sleep(BETWEEN_REQUESTS_MS);

  return kaspiAmount;
}

async function processSingleDeal(dealId) {
  try {
    const deal = await b24("crm.deal.get", { id: dealId });
    if (shouldSkipDeal(deal)) {
      log(
        `Skipped deal ${dealId}: ${SKIP_IF_FIELD}=${deal[SKIP_IF_FIELD] ?? ""}`
      );
      return 0;
    }

    const kaspiAmount = await clearDealProducts(deal);
    log(
      `Cleared products in deal ${dealId}, set ${SKIP_IF_FIELD}=${SKIP_IF_VALUE}` +
        (kaspiAmount ? `, OPPORTUNITY=${kaspiAmount}` : "")
    );
    return 1;
  } catch (error) {
    log(`Failed for deal ${dealId}: ${error.message}`);
    return 0;
  }
}

async function processStage(stageId) {
  let start = 0;
  let cleared = 0;
  let skipped = 0;

  while (true) {
    const deals = await b24("crm.deal.list", {
      filter: { STAGE_ID: stageId },
      select: DEAL_SELECT,
      start,
    });

    if (!Array.isArray(deals) || deals.length === 0) {
      break;
    }

    for (const deal of deals) {
      if (shouldSkipDeal(deal)) {
        skipped++;
        log(
          `Skipped deal ${deal.ID} (${deal.TITLE || ""}): ${SKIP_IF_FIELD}=${deal[SKIP_IF_FIELD] ?? ""}`
        );
        continue;
      }

      try {
        const kaspiAmount = await clearDealProducts(deal);
        cleared++;
        log(
          `Cleared products in deal ${deal.ID} (${deal.TITLE || ""}), set ${SKIP_IF_FIELD}=${SKIP_IF_VALUE}` +
            (kaspiAmount ? `, OPPORTUNITY=${kaspiAmount}` : "")
        );
      } catch (error) {
        log(`Failed for deal ${deal.ID}: ${error.message}`);
      }
    }

    if (deals.length < 50) {
      break;
    }
    start += 50;
  }

  log(`Stage ${stageId}: skipped ${skipped}`);
  return cleared;
}

async function main() {
  assertConfig();
  log("Start cleanup job");

  if (FORCE_DEAL_ID !== null) {
    const count = await processSingleDeal(FORCE_DEAL_ID);
    log(`Done (single deal mode). Cleared: ${count}`);
    return;
  }

  let totalCleared = 0;
  for (const stageId of TARGET_STAGE_IDS) {
    const stageCleared = await processStage(stageId);
    totalCleared += stageCleared;
    log(`Stage ${stageId} done. Cleared: ${stageCleared}`);
  }

  log(`Done. Total cleared: ${totalCleared}`);
}

main().catch((error) => {
  log(`Fatal: ${error.message}`);
  process.exit(1);
});
