'use strict';

class Mutex {
  constructor() { this.tail = Promise.resolve(); }
  async runExclusive(fn) {
    let release;
    const prior = this.tail;
    this.tail = new Promise(resolve => { release = resolve; });
    await prior;
    try { return await fn(); }
    finally { release(); }
  }
}

module.exports = { Mutex };
