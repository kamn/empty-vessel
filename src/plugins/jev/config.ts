import { Schema } from "effect"
import { described, setting } from "empty-vessel"

// Jev's settings (config.json: plugins.jev.config; or EMPTY_VESSEL_JEV_API_KEY for one run). The key is Redacted: it
// prints as <redacted>, so it can't end up in a log or an error.
export const settings = described({
  apiKey: setting(Schema.RedactedFromValue(Schema.String), "Your Jev API key, from TypeSafe AI (or the key of the service at url)"),
  url: setting(Schema.String, "Where decisions are asked: any service with Jev's format, e.g. https://openrouter.ai/api/v1/decisions", { default: "https://api.typesafe.ai/v1/systemone" }),
  model: setting(Schema.String, "The decision model, by that service's name for it, e.g. liquid/d1.3", { default: "jev-latest" }),
  provider: setting(Schema.Record(Schema.String, Schema.Unknown), 'OpenRouter\'s routing, sent as written, e.g. { "only": ["liquid"], "zdr": true, "allow_fallbacks": false }', { optional: true }),
})
