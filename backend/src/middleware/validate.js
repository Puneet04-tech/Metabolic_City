import { validationResult } from 'express-validator';

/**
 * The first failed rule's message, or null when the request passed every
 * validator. Routes answer with one message so the client never has to read a
 * list of errors to show a single hint.
 */
export function validationMessage(req) {
  const errors = validationResult(req);
  return errors.isEmpty() ? null : errors.array()[0].msg;
}

/** Express middleware: stop the request with 422 when a validator failed. */
export function requireValidInput(req, res, next) {
  const message = validationMessage(req);
  if (message) return res.status(422).json({ message });
  return next();
}
