// Stands in for `async-lock`, which isomorphic-git uses for one lock across the whole process. Desks that share a process would wait in it for one another, and
// Cloudflare refuses work done for one desk by another, so saves made at the same moment failed. A desk's changes to its repository already take turns (`#next` in desk.js).
// Its searches don't, and read safely because files.js reads and replaces a file in one go.
export default class {
  async acquire(_key, run) {
    return run();
  }
}
