// Adapt the pinned Scramjet 1.1.0 bundle so sites keep their logins.
import { replaceOnce } from "./libcurl-adapter.js";

const socketHeaders =
	'let a=e.bare.createWebSocket(n.args[0],n.args[1],null,{"User-Agent":t.navigator.userAgent,Origin:e.url.origin';

export function adaptScramjet(source) {
	// Browsers send a site's cookies when it opens a WebSocket. Scramjet doesn't,
	// so live connections such as Chess.com games look logged out.
	source = replaceOnce(
		source,
		socketHeaders,
		socketHeaders +
			',...(c=>c&&{Cookie:c})(e.cookieStore.getCookies(new URL(String(n.args[0]).replace(/^ws/i,"http"),e.url),!1))'
	);
	// A page can read back an address Scramjet has already rewritten and use it
	// again, as Chess.com does for its board and pieces. Rewriting it twice breaks it.
	source = replaceOnce(
		source,
		"let i=a(e,r);if(!i)return e;",
		"let i=a(e,r);if(!i)return e;if(i.href.startsWith(location.origin+n.$W.prefix))return i.href;"
	);
	// Tells the page about each new cookie. Scramjet sends the cookie's position
	// in the list instead, so pages keep using the old value.
	return replaceOnce(
		source,
		"for(let t in x)if(h)",
		"for(let t of[].concat(x))if(h)"
	);
}
