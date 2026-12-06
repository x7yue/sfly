export const view = new Proxy({}, { get: (target, key) => Reflect.get(target, key) });
