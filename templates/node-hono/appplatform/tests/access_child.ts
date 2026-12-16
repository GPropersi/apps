// Test-only child entry (never built into dist/ or copied to the image): runs the real AccessVerifier with the default
// global `fetch` against the JWKS URL in argv[2] for the token in argv[3], and prints `ok <email>` or
// `rejected <reason>` (plus ` <cause>` for keys unavailable). Run under `NODE_EXTRA_CA_CERTS` to prove the trust
// mechanism the image test relies on.
import { AccessRejected, AccessVerifier } from "../access.js";

const [, , jwksUrl, token] = process.argv;
const verifier = new AccessVerifier("test.cloudflareaccess.com", "test-aud", { jwksUrl });
try {
  console.log("ok " + (await verifier.verify(token ?? "")));
} catch (e) {
  if (e instanceof AccessRejected) {
    console.log("rejected " + e.reason + (e.cause ? " " + e.cause : ""));
  } else {
    console.log("error");
  }
}
