export const skipPackages = ['@types', 'webpack'];
export const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

// 只接受普通包名和 @scope/name，保证替换、删除操作落在单个包目录内。
export const PACKAGE_NAME = /^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/;
