/**
 * Re-export of the single checker implementation kept in web/api/_lib/checker.mjs.
 * The Vercel project root is web/, so the serverless API can only bundle files
 * under web/. Keeping one copy avoids duplicated code between the CLI and the API.
 */
export * from "../web/api/_lib/checker.mjs";
