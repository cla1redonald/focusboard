# Spec: Trust only FocusBoard's own addresses

## What
When a capture is saved, the server starts AI processing by calling `/api/capture/process`. It will make that call only when the request came in on one of FocusBoard's own addresses. The API also stops trusting browser requests from two old `vercel.app` addresses.

## Why
The address for the call is built from the incoming request, and the call carries an internal secret. The address should be one we control (issue #85).

The list the API already trusts for browser requests (`isAllowedOrigin`) is the wrong one to use here. It leaves out the live addresses, `focusboard.roami.help` and `focusboardapp.vercel.app`, and it includes `focusboard.vercel.app` and `focusboard-alpha.vercel.app`. Other people's sites are at those two now, so they come off the list.

## Success Criteria
- [ ] AC1: A capture sent to `focusboard.roami.help` or `focusboardapp.vercel.app`, in capital or small letters, or to a deployment address that starts with `focusboard` and ends with `-claire-donalds-projects.vercel.app`, is processed by exactly one call to `https://<that address in small letters>/api/capture/process` [unit]
- [ ] AC2: A capture sent to any other address, or with no address, makes no processing call; this includes `focusboard.vercel.app`, `focusboard-alpha.vercel.app` and localhost [unit]
- [ ] AC3: When no processing call is made because of the address, the capture is still saved and the response is the same success as today, with `captureId` and `source` [unit]
- [ ] AC4: When no processing call is made because of the address, the server logs one error that includes the capture's id and does not include the internal secret [unit]
- [ ] AC5: A capture made through the MCP connector (`POST /api/mcp`) follows the same rule: processed on a FocusBoard address, saved but not processed on any other [unit]
- [ ] AC6: A browser request from `https://focusboard.vercel.app` or `https://focusboard-alpha.vercel.app` gets no `Access-Control-Allow-Origin` header, on the main API and on the separate functions that use `api/_lib/cors.ts` [unit]
- [ ] AC7: A browser request from FocusBoard's deployment addresses, `http://localhost:5173` or `http://localhost:3000` still gets `Access-Control-Allow-Origin` set to its own address, in both places [unit]
- [ ] AC8: After the deploy, a real capture on `focusboard.roami.help` reaches AI processing, and so does one sent through the Cloudflare Worker that phone and email captures use [manual]

## Constraints
- "Address" means the request's `Host` header. Capital letters do not matter: the comparison and the call both use lower case.
- In a deployment address, the part between `focusboard` and `-claire-donalds-projects.vercel.app` holds only letters, digits and hyphens, or is empty.
- The whole header has to be a known host name. One with a port, a path, a user name or anything else added is not a FocusBoard address.
- The logged error does not include the text of the capture.
- What is sent in the processing call (`capture_id`, `user_id`, `internal_secret`, `auto_add`) does not change.
- A processing call that fails still does not change the response.
- Apart from removing the two addresses, `isAllowedOrigin`, `api/_lib/cors.ts` and the other CORS headers do not change. The `/.well-known/` routes do not change.
- No new environment variable and no new dependency.
- The docs say that a new domain must be added to the list, or captures on it will not be processed.

## Out of Scope
- Any other change to which sites browsers may call the API from. The live addresses do not need adding: the app calls the API on its own address.
- Processing captures that were saved without a processing call.
- Captures from a local dev server, where the processing call already fails today.
