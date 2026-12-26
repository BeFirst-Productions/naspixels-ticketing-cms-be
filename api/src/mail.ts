import nodemailer from "nodemailer";
import type { Mail } from "./app.ts";

// SMTP when SMTP_HOST is set; otherwise (development only) the message goes to the console.
export function mailer(env = process.env): Mail {
  if (!env.SMTP_HOST) {
    // MAIL=log is a deliberate choice for a demo: messages, temporary passwords included, go to the log, not to people
    if (env.NODE_ENV === "production" && env.MAIL !== "log") throw new Error("Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and MAIL_FROM, or MAIL=log.");
    return async (to, subject, text) => console.log(`[mail, not sent] to ${to}: ${subject}\n${text}\n`);
  }
  const port = Number(env.SMTP_PORT ?? 465);
  const transport = nodemailer.createTransport({ host: env.SMTP_HOST, port, secure: port === 465, auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } });
  return async (to, subject, text) => { await transport.sendMail({ from: env.MAIL_FROM, to, subject, text }); };
}
