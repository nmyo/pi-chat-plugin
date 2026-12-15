'use strict';
// qq.js sends through node:https so it can keep one connection warm between a
// question and the reply. The bridge tests therefore replace that module rather
// than the global fetch, which the bridge no longer uses. The fake mirrors the
// small part of the API the bridge touches: Agent, request and get.
class Agent {
  constructor(options) { this.options = options; }
}

function makeHttps(handler) {
  function once(options, body, onResponse, onError) {
    Promise.resolve()
      .then(() => handler(options, body))
      .then(({status = 200, body: payload = {}} = {}) => {
        const events = {data: [], end: []};
        // A binary payload is a file download, not a JSON API call: the bridge pipes
        // the response straight to disk, so it needs `pipe` and raw chunks rather
        // than a stringified body.
        const binary = Buffer.isBuffer(payload);
        if (binary) {
          const res = require('node:stream').Readable.from([payload]);
          res.statusCode = status;
          return onResponse(res);
        }
        // A response's body is delivered as chunks, the way a socket delivers them:
        // Buffers split every 64KB for a file download, one stringified chunk for a
        // JSON API reply. Stringifying a 21MB image produced a 44MB JSON string and
        // 1.8s of work, which made the oversized-image test fail on timing.
        const chunks = () => (binary
          ? Array.from({length: Math.ceil(payload.length / 65536)},
            (_, i) => payload.subarray(i * 65536, (i + 1) * 65536))
          : [JSON.stringify(payload)]);
        const res = {
          statusCode: status,
          setEncoding() {},
          pipe(writable) {
            if (!binary) { writable.end(JSON.stringify(payload)); return writable; }
            setImmediate(() => {
              for (let i = 0; i < payload.length; i += 65536) writable.write(payload.subarray(i, i + 65536));
              writable.end();
            });
            writable.on('error', () => {});
            return writable;
          },
          on(name, fn) {
            if (events[name]) {
              events[name].push(fn);
              // Deliver after the caller has registered its listeners.
              if (binary && name === 'end') { setImmediate(() => events.end.forEach(f => f())); return res; }
              if (name === 'data') {
                const body = chunks();
                setImmediate(() => {
                  for (const chunk of body) events.data.forEach(f => f(chunk));
                });
                return res;
              }
              setImmediate(() => events.end.forEach(f => f()));
            }
            return res;
          },
        };
        onResponse(res);
      })
      .catch(error => onError(error));
  }

  function request(options, onResponse) {
    const errors = [];
    let body = '';
    let ended = false;
    const req = {
      on(name, fn) { if (name === 'error') errors.push(fn); return req; },
      write(chunk) { body += chunk; return true; },
      end() {
        // get() already ends the request; a second end must not fire the handler
        // twice or the response is delivered to a caller that has moved on.
        if (ended) return;
        ended = true;
        once(options, body, onResponse, error => errors.forEach(fn => fn(error)));
      },
      destroy(error) { errors.forEach(fn => fn(error)); },
    };
    return req;
  }

  return {
    Agent,
    request,
    // https.get() is request() followed by end(); the real module sends the request
    // without an explicit call, and downloadTo relies on that.
    get(url, options, onResponse) {
      const target = typeof url === 'string' ? new URL(url) : url;
      const req = request({...options, hostname: target.hostname, path: target.pathname}, onResponse);
      req.end();
      return req;
    },
  };
}

module.exports = {makeHttps, Agent};
