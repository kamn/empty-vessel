import * as Schema from "effect/Schema"

// The host owns the ledger. Cells can request one specific operation, never pass
// through a command line, a mailbox credential, or an arbitrary action to run.
const id = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999999999 }))
const text = Schema.String.check(Schema.isMaxLength(1000))
export const ResponsibilityRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literals(["list", "brief", "recent", "audit"]) }),
  Schema.Struct({ action: Schema.Literal("watch"), source: Schema.String, goal: Schema.optional(text) }),
  Schema.Struct({ action: Schema.Literal("opportunities"), responsibility: Schema.optional(id) }),
  Schema.Struct({ action: Schema.Literal("budget"), calls: Schema.optional(Schema.Int) }),
  Schema.Struct({ action: Schema.Literal("briefing"), hourUTC: Schema.optional(Schema.Union([Schema.Int, Schema.Literal("off")])) }),
  Schema.Struct({ action: Schema.Literals(["pause", "resume", "cancel", "complete", "check", "keep", "history", "memory"]), responsibility: id }),
  Schema.Struct({ action: Schema.Literals(["feedback", "guidance", "until"]), responsibility: id, text }),
  // The context file is Markdown. Without text, read it.
  Schema.Struct({ action: Schema.Literal("context"), responsibility: id, text: Schema.optional(Schema.String.check(Schema.isMaxLength(8000))), why: Schema.optional(text) }),
  Schema.Struct({ action: Schema.Literal("goal"), responsibility: id, text, why: Schema.optional(text) }),
  Schema.Struct({ action: Schema.Literal("versions"), responsibility: id, version: Schema.optional(id) }),
  Schema.Struct({ action: Schema.Literal("restore"), responsibility: id, version: id }),
  Schema.Struct({ action: Schema.Literal("mode"), responsibility: id, value: Schema.Literals(["suggest", "prepare"]) }),
  Schema.Struct({ action: Schema.Literal("project"), responsibility: id, value: Schema.Literals(["on", "off"]) }),
  Schema.Struct({ action: Schema.Literal("delegate"), responsibility: id, value: Schema.Literals(["once", "off"]) }),
  Schema.Struct({ action: Schema.Literals(["draft", "prepare"]), opportunities: Schema.Array(id).check(Schema.isMinLength(1), Schema.isMaxLength(20)) }),
  Schema.Struct({ action: Schema.Literal("later"), opportunity: id, hours: Schema.optional(Schema.Int) }),
  Schema.Struct({ action: Schema.Literal("work"), opportunity: id, page: Schema.optional(id) }),
  Schema.Struct({ action: Schema.Literals(["why", "done", "dismiss", "adopt", "mute", "auto", "reset"]), opportunity: id }),
])
export type ResponsibilityRequest = typeof ResponsibilityRequest.Type
