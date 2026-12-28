'use strict';
/** An answer with a status and a sentence for people; `extra` adds fields to the JSON (e.g. {account:"linked", to:"eli"}). */
class HttpError extends Error {
  constructor(code, message, extra = null) { super(message); this.code = code; this.extra = extra; }
}
module.exports = { HttpError };
