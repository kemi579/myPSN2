import { HttpError, readJson } from './http.mjs';

// Candidate FW 13.60 title-sync adapter. Leave unmounted until a PS5 wire
// capture confirms status and response type.
const TITLE_PATH = /^\/v1\/users\/me\/apps\/([A-Z0-9_-]{1,32})$/;
const DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/;

export function createNativeCloudTitleApi({ titleSync, store }) {
  if (!titleSync || !store) throw new Error('Native cloud title and data stores required.');
  return async function handle(req, res, pathname, accountId) {
    if (!/^[0-9]{1,20}$/.test(String(accountId)))
      throw new HttpError(401, 'Bound console required.');
    const match = TITLE_PATH.exec(pathname);
    if (!match) throw new HttpError(404, 'Native title route not found.');
    if (req.method !== 'PUT') throw new HttpError(405, 'Use PUT for title sync.');
    if (req.headers['x-psn-sync-operation'] !== 'begin')
      throw new HttpError(501, 'Title sync operation is not implemented.');
    const base = req.headers['x-psn-sync-revision'];
    if (typeof base !== 'string' || !DECIMAL.test(base) ||
        BigInt(base) > 18446744073709551615n)
      throw new HttpError(400, 'Invalid title sync revision.');
    const body = await readJson(req);
    try { await titleSync.pruneExpired(store, accountId, match[1]); }
    catch (error) {
      throw new HttpError(/busy|changed/i.test(error.message) ? 409 : 503,
        'Pending title cleanup could not complete.');
    }
    let next;
    try { next = titleSync.begin(accountId, match[1], base, body); }
    catch (error) {
      throw new HttpError(/conflict|pending|already/i.test(error.message) ? 409 : 400,
        error.message);
    }
    // The native parser copies this JSON field into an eight-byte integer.
    // Serialize the decimal directly so it retains all 64 bits.
    const response = `{"syncRevision":${next}}`;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(response),
    });
    res.end(response);
  };
}
