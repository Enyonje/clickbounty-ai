import { getRequestUrl } from "../lib/request.server";
import { servedAt } from "./address";

// Notes the host this request came in on, as the server received it (see
// storeOrigins in order.server.ts for why the forwarded headers are not read).
export function noteServedAt(): void {
	try {
		servedAt(getRequestUrl({ xForwardedHost: false, xForwardedProto: false }).host);
	} catch {
		// No request in scope: the page keeps the address it already has.
	}
}
