export const el = (kind, props, ...children) => ({ kind, props: props ?? {}, children });
export const clock = (iso) => new Date(iso).toLocaleString("en-GB", { weekday: "short", hour: "numeric", minute: "2-digit" });
