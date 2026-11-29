/**
 * Deployed builds. The relative API path is rewritten to the hosted API by
 * vercel.json; swapped in for environment.ts by production fileReplacements.
 * Not a secret: this URL is visible in the shipped bundle either way.
 */
export const environment = {
  production: true,
  apiBase: '/api/v1',
};
