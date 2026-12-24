import { describe, expect, it } from 'vitest';
import { parse } from 'node-html-parser';
import {
	CAPTCHA_IMAGE_HOSTS,
	clickThroughFrom,
	clickThroughUrl,
	createCookieJar,
	robotCheck
} from './wall.ts';

const fixtures = Object.fromEntries(
	Object.entries(
		// Stryker disable next-line all: import.meta.glob needs literal args for Vite's static transform
		import.meta.glob<string>('./fixtures/*.html', { query: '?raw', import: 'default', eager: true })
	).map(([path, html]) => [path.replace(/^\.\/fixtures\//, '').replace(/\.html$/, ''), html])
);

const form = (attrs: string, inner = '<input type="hidden" name="a" value="1">') =>
	`<form ${attrs}>${inner}</form>`;
const WALL = 'method="get" action="/errors_page/validateCaptcha"';

describe('clickThroughUrl', () => {
	it('builds the submit URL from the recorded wall', () => {
		const url = new URL(clickThroughUrl(fixtures['recorded-captcha-continue']) as string);

		expect(url.origin + url.pathname).toBe('https://www.amazon.co.uk/errors_page/validateCaptcha');
		expect([...url.searchParams.keys()]).toEqual(['amzn', 'amzn-r', 'field-keywords']);
		expect(url.searchParams.get('amzn-r')).toBe('/');
		expect(url.searchParams.get('field-keywords')).toBe('BJLEFX');
	});

	it('accepts an uppercase method', () => {
		expect(clickThroughUrl(form('method="GET" action="/errors/validateCaptcha"'))).toBe(
			'https://www.amazon.co.uk/errors/validateCaptcha?a=1'
		);
	});

	it('refuses every fixture that is not the wall', () => {
		for (const [name, html] of Object.entries(fixtures)) {
			if (name !== 'recorded-captcha-continue') expect(clickThroughUrl(html), name).toBeNull();
		}
	});

	it('refuses a form a person has to fill in', () => {
		expect(clickThroughUrl(form(WALL, '<input type="text" name="field-keywords">'))).toBeNull();
		expect(clickThroughUrl(form(WALL, '<input name="field-keywords">'))).toBeNull();
		expect(clickThroughUrl(form(WALL, '<img src="captcha.jpg">'))).toBeNull();
	});

	it('refuses a form with one field to fill in among its hidden ones, image or not', () => {
		const hidden = '<input type="hidden" name="amzn" value="1">';
		const text = '<input type="text" name="field-keywords">';
		expect(clickThroughUrl(form(WALL, hidden + text))).toBeNull();
		expect(clickThroughUrl(form(WALL, text + hidden))).toBeNull();
	});

	it('submits a hidden field without a name or a value as empty', () => {
		const url = 'https://www.amazon.co.uk/errors_page/validateCaptcha';
		expect(clickThroughUrl(form(WALL, '<input type="hidden" value="1">'))).toBe(`${url}?=1`);
		expect(clickThroughUrl(form(WALL, '<input type="hidden" name="b">'))).toBe(`${url}?b=`);
	});

	it('refuses anything that is not a GET to amazon.co.uk', () => {
		expect(clickThroughUrl(form('action="/errors/validateCaptcha"'))).toBeNull();
		expect(clickThroughUrl(form('method="post" action="/errors/validateCaptcha"'))).toBeNull();
		expect(
			clickThroughUrl(form('method="get" action="https://evil.example/validateCaptcha"'))
		).toBeNull();
	});

	it('refuses a page with no such form', () => {
		expect(clickThroughUrl('')).toBeNull();
		expect(clickThroughUrl(form('method="get" action="/s"'))).toBeNull();
	});
});

describe('clickThroughFrom', () => {
	it('agrees with clickThroughUrl on every fixture and form', () => {
		const samples = [
			...Object.values(fixtures),
			form(WALL),
			form('method="GET" action="/errors/validateCaptcha"'),
			form(WALL, '<input type="text" name="field-keywords">'),
			form('method="get" action="https://evil.example/validateCaptcha"'),
			''
		];
		for (const html of samples) {
			expect(clickThroughFrom(parse(html)), html.slice(0, 60)).toBe(clickThroughUrl(html));
		}
		expect(clickThroughFrom(parse(fixtures['recorded-captcha-continue']))).toMatch(
			/^https:\/\/www\.amazon\.co\.uk\/errors_page\/validateCaptcha\?/
		);
	});

	it('reads the root it is given, not the page it came from', () => {
		const root = parse(fixtures['recorded-captcha-continue']);
		root.querySelector('form[action*="validateCaptcha"]')?.remove();
		expect(clickThroughFrom(root)).toBeNull();
	});
});

const CAPTCHA = fixtures['synthetic-captcha'];
const BUTTON = fixtures['recorded-captcha-continue'];
const IMAGE_URL = 'https://images-na.ssl-images-amazon.com/captcha/synthetic/Captcha_synthetic.jpg';

/** The page with one piece of its markup swapped; throws if that piece is not there once. */
function swap(html: string, from: string, to: string): string {
	expect(html.split(from), from).toHaveLength(2);
	return html.replace(from, () => to);
}

const kindOf = (html: string) => robotCheck(parse(html)).kind;

function characters(html: string) {
	const check = robotCheck(parse(html));
	if (check.kind !== 'characters') throw new Error(`not a captcha to solve: ${check.kind}`);
	return check;
}

describe('robotCheck', () => {
	it('the known captcha', () => {
		expect(characters(CAPTCHA).imageUrl).toBe(IMAGE_URL);
		for (const [from, to] of [
			['method="get"', 'method="GET"'],
			['/errors/validateCaptcha', '/errors_page/validateCaptcha'],
			['/errors/validateCaptcha', 'https://www.amazon.co.uk/errors/validateCaptcha'],
			['type="text"', 'type="TEXT"']
		]) {
			expect(kindOf(swap(CAPTCHA, from, to)), to).toBe('characters');
		}
		for (const host of CAPTCHA_IMAGE_HOSTS) {
			const page = swap(CAPTCHA, 'images-na.ssl-images-amazon.com', host);
			expect(characters(page).imageUrl).toBe(IMAGE_URL.replace(/\/\/[^/]+/, `//${host}`));
		}
	});

	it('takes the two token fields in either order', () => {
		const amzn = '<input type="hidden" name="amzn" value="SyntheticToken000">';
		const amznR = '<input type="hidden" name="amzn-r" value="&#047;dp&#047;B0TESTPLN1">';
		const check = characters(swap(CAPTCHA, amzn + amznR, amznR + amzn));
		expect(check.imageUrl).toBe(IMAGE_URL);
		expect([...new URL(check.answerUrl('ABCXYZ')).searchParams]).toEqual([
			['amzn-r', '/dp/B0TESTPLN1'],
			['amzn', 'SyntheticToken000'],
			['field-keywords', 'ABCXYZ']
		]);
	});

	it('an image outside the form is not the captcha image', () => {
		const pixel = '<img src="https://elsewhere.example/pixel.gif">';
		expect(characters(swap(CAPTCHA, '</body>', `${pixel}</body>`)).imageUrl).toBe(IMAGE_URL);
	});

	const END = '</form>';
	const IMG = `<img src="${IMAGE_URL}">`;
	const ACTION = 'action="/errors/validateCaptcha"';
	it.each<[string, string, string]>([
		['POST', 'method="get"', 'method="post"'],
		['no method', 'method="get" ', ''],
		['another action path', ACTION, 'action="/errors/other/validateCaptcha"'],
		['a longer action path', ACTION, 'action="/errors/validateCaptcha/2"'],
		['an action with a query', ACTION, 'action="/errors/validateCaptcha?x=1"'],
		['an action that is no URL', ACTION, 'action="https://[validateCaptcha"'],
		['another action host', ACTION, 'action="https://evil.example/errors/validateCaptcha"'],
		['amazon.com', ACTION, 'action="https://www.amazon.com/errors/validateCaptcha"'],
		['an http action', ACTION, 'action="http://www.amazon.co.uk/errors/validateCaptcha"'],
		['a second form', '</body>', '<form action="/s"></form></body>'],
		['a second text input', END, `<input type="text" name="more">${END}`],
		['a second answer field', END, `<input type="text" name="field-keywords">${END}`],
		['an input with no type', END, `<input name="more">${END}`],
		['a password', END, `<input type="password" name="more">${END}`],
		['a file', END, `<input type="file" name="more">${END}`],
		['a checkbox', END, `<input type="checkbox" name="more">${END}`],
		['a select', END, `<select name="more"></select>${END}`],
		['a textarea', END, `<textarea name="more"></textarea>${END}`],
		['an iframe', END, `<iframe src="https://puzzle.example/"></iframe>${END}`],
		['an iframe outside the form', '</body>', '<iframe src="/x"></iframe></body>'],
		['a field outside the form', '</body>', '<input type="text" name="more"></body>'],
		['an extra hidden field', END, `<input type="hidden" name="more" value="1">${END}`],
		['an unknown hidden name', 'name="amzn-r"', 'name="amzn-x"'],
		['the same hidden name twice', 'name="amzn-r"', 'name="amzn"'],
		[
			'a hidden field of another type',
			'type="hidden" name="amzn-r"',
			'type="password" name="amzn-r"'
		],
		['a missing token', '<input type="hidden" name="amzn" value="SyntheticToken000">', ''],
		['field-keywords renamed', 'name="field-keywords"', 'name="field-other"'],
		['field-keywords as a password', 'type="text"', 'type="password"'],
		['no image', IMG, ''],
		['an image with no src', IMG, '<img>'],
		['an image address that is no URL', IMAGE_URL, 'https://[captcha/a.jpg'],
		['two images', IMG, IMG + IMG],
		['an image on another host', 'images-na.ssl-images-amazon.com', 'evil.example'],
		['a look-alike image host', 'ssl-images-amazon.com/', 'ssl-images-amazon.com.evil.example/'],
		['an http image', 'https://images-na', 'http://images-na'],
		['an image on a port', 'amazon.com/captcha', 'amazon.com:8443/captcha'],
		['an image URL with a user', 'https://images-na', 'https://user@images-na'],
		['an image URL with a password', 'https://images-na', 'https://:pw@images-na'],
		['an image outside /captcha/', '.com/captcha/', '.com/images/captcha/'],
		['an image that climbs out of /captcha/', '/captcha/synthetic/', '/captcha/../images/'],
		['a button with a name', 'button type="submit"', 'button type="submit" name="go"'],
		['a button with a formaction', 'button type="submit"', 'button type="submit" formaction="/s"'],
		['a button with a formmethod', 'button type="submit"', 'button type="submit" formmethod="post"']
	])('changed form: %s', (_name, from, to) => {
		const page = parse(swap(CAPTCHA, from, to));
		expect(robotCheck(page)).toEqual({ kind: 'other' });
		expect(clickThroughFrom(page)).toBeNull();
	});

	it('button-only stays button-only', () => {
		expect(robotCheck(parse(BUTTON))).toEqual({ kind: 'button', url: clickThroughUrl(BUTTON) });
		expect(clickThroughUrl(BUTTON)).toContain('field-keywords=BJLEFX');

		for (const [from, to] of [
			[END, `<select name="more"></select>${END}`],
			[END, `<textarea name="more"></textarea>${END}`],
			[END, `<iframe src="/x"></iframe>${END}`],
			['</body>', '<form action="/s"></form></body>'],
			['</body>', '<input type="text" name="more"></body>'],
			['</body>', `${IMG}</body>`],
			[END, `<img src="https://m.media-amazon.com/images/logo.png">${END}`],
			['button type="submit"', 'button type="submit" formaction="/s"'],
			['button type="submit"', 'button type="submit" name="go"'],
			['/errors_page/validateCaptcha', '/errors_page/validateCaptcha/2'],
			['method="get"', 'method="post"']
		]) {
			const page = swap(BUTTON, from, to);
			expect(clickThroughUrl(page), to).toBeNull();
			expect(kindOf(page), to).toBe('other');
		}
	});

	it('any other robot check is other', () => {
		expect(kindOf(fixtures['synthetic-puzzle'])).toBe('other');
		expect(kindOf(fixtures['synthetic-captcha-changed'])).toBe('other');
	});

	it('a sign-in page is no captcha', () => {
		expect(kindOf(fixtures['synthetic-sign-in'])).toBe('none');
		expect(clickThroughUrl(fixtures['synthetic-sign-in'])).toBeNull();
	});

	it.each([
		['form action', '<form action="/Captcha/verify"></form>'],
		['script URL', '<script src="https://x.example/captcha.js"></script>'],
		['frame URL', '<iframe src="https://x.example/captcha"></iframe>'],
		['image URL', '<img src="https://x.example/CAPTCHA/1.jpg">'],
		['id', '<div id="captcha-box"></div>'],
		['title', '<title>Captcha</title>']
	])('a captcha named only in its %s is a robot check, unless on a product page', (_name, html) => {
		expect(kindOf(html)).toBe('other');
		expect(kindOf(`<span id="productTitle">Thing</span>${html}`)).toBe('none');
	});

	it('the word captcha in text or a link is no robot check', () => {
		expect(kindOf('<p>captcha</p><a href="/captcha">captcha</a>')).toBe('none');
		expect(kindOf('')).toBe('none');
	});
});

describe('answer URL', () => {
	it('sends the tokens and the answer, and nothing else', () => {
		const url = new URL(characters(CAPTCHA).answerUrl('ABCXYZ'));
		expect(url.origin + url.pathname).toBe('https://www.amazon.co.uk/errors/validateCaptcha');
		expect([...url.searchParams]).toEqual([
			['amzn', 'SyntheticToken000'],
			['amzn-r', '/dp/B0TESTPLN1'],
			['field-keywords', 'ABCXYZ']
		]);
	});

	it.each(['', 'ABCDE', 'ABCDEFG', 'abcdef', 'ABC1EF', 'ABC EF', 'ABCDEF\n', ' ABCDEF', 'ÀBCDEF'])(
		'refuses %j without repeating it',
		(answer) => {
			let message = '';
			try {
				characters(CAPTCHA).answerUrl(answer);
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message).toBe('a captcha answer is six letters A to Z');
		}
	);
});

describe('createCookieJar', () => {
	const headers = (...cookies: string[]) => {
		const result = new Headers();
		for (const cookie of cookies) result.append('set-cookie', cookie);
		return result;
	};

	it('starts empty', () => {
		expect(createCookieJar().header()).toBeNull();
	});

	it('keeps name and value only, and a value may hold an equals sign', () => {
		const jar = createCookieJar();
		jar.store(headers('a=1; path=/; secure', 'b=x=y==; domain=.amazon.co.uk'));
		expect(jar.header()).toBe('a=1; b=x=y==');
	});

	it('replaces a cookie of the same name', () => {
		const jar = createCookieJar();
		jar.store(headers('a=1'));
		jar.store(headers('a=2'));
		expect(jar.header()).toBe('a=2');
	});

	it('ignores a line with no name', () => {
		const jar = createCookieJar();
		jar.store(headers('=1', 'bare'));
		expect(jar.header()).toBeNull();
	});
});
