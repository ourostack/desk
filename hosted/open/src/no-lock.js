// Stands in for `async-lock`, which isomorphic-git uses for one lock across the whole process. Desks that share a process would wait in it for one another, and
// Cloudflare refuses work done for one desk by another, so one of two saves at the same moment failed. Each desk already does one thing at a time to its repository (`#next` in desk.js).
export default class {
  async acquire(_key, run) {
    return run();
  }
}
