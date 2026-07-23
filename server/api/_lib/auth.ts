// Shared operator-credential check for the API routes. Underscore-prefixed
// folders under api/ are not treated as routes by Vercel, so this is safe
// shared code. Two accepted secrets: APP_BEARER_TOKEN (the iOS app's baked
// token) and CONSOLE_PASSWORD (the web console passphrase). Empty env values
// are ignored so an unset var can't authorize "Bearer ".
export function authorize(request: Request): boolean {
  const accepted = [process.env.APP_BEARER_TOKEN, process.env.CONSOLE_PASSWORD].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const auth = request.headers.get("authorization");
  const presented = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  return presented !== null && accepted.includes(presented);
}
