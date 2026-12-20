// Runs before every request: only visitors with a valid session cookie get through.
import { gate } from "../lib/gate.mjs";

export default async (request) => {
  return gate(request, {
    APP_PASSWORD: Netlify.env.get("APP_PASSWORD"),
    SESSION_SECRET: Netlify.env.get("SESSION_SECRET"),
  });
};

export const config = { path: "/*" };
