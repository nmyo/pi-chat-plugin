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
        const res = {
          statusCode: status,
          setEncoding() {},
          on(name, fn) {
            if (events[name]) {
              events[name].push(fn);
              // Deliver after the caller has registered its listeners.
              setImmediate(() => {
                if (name === 'data') events.data.forEach(f => f(JSON.stringify(payload)));
                if (name === 'end') events.end.forEach(f => f());
              });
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
    const req = {
      on(name, fn) { if (name === 'error') errors.push(fn); return req; },
      write(chunk) { body += chunk; return true; },
      end() { once(options, body, onResponse, error => errors.forEach(fn => fn(error))); },
      destroy(error) { errors.forEach(fn => fn(error)); },
    };
    return req;
  }

  return {
    Agent,
    request,
    get(url, options, onResponse) {
      const target = typeof url === 'string' ? new URL(url) : url;
      return request({...options, hostname: target.hostname, path: target.pathname}, onResponse);
    },
  };
}

module.exports = {makeHttps, Agent};
