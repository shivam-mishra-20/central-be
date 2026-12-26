/**
 * A storage bucket that records instead of storing.
 *
 * Stands in for src/config/firebase.ts, so a suite can drive the REAL routes
 * that upload, sign and delete files with no Firebase and no network, and then
 * look at which paths were touched. Import it after scheduleRouteHarness and
 * before requiring any router.
 */

// The fake answers for Firebase's own untyped edges.
/* eslint-disable @typescript-eslint/no-explicit-any */

export const bucketLog = {
  saved: [] as string[],
  signed: [] as string[],
  deleted: [] as string[],
  clear(): void {
    this.saved.length = 0;
    this.signed.length = 0;
    this.deleted.length = 0;
  },
};

const bucket = {
  name: 'test-bucket',
  file(path: string) {
    return {
      name: path,
      async save() {
        bucketLog.saved.push(path);
      },
      async delete() {
        bucketLog.deleted.push(path);
      },
      async getSignedUrl() {
        bucketLog.signed.push(path);
        return [`https://signed.example/${path}`];
      },
      async makePublic() {
        /* nothing to do */
      },
      async exists() {
        return [true];
      },
      async getMetadata() {
        return [{}];
      },
      publicUrl: () => `https://public.example/${path}`,
    };
  },
};

const storage = { bucket: () => bucket };
const admin: any = { apps: [{}], storage: () => storage };
const modulePath = require.resolve('../../src/config/firebase');
require.cache[modulePath] = {
  id: modulePath,
  filename: modulePath,
  loaded: true,
  exports: { __esModule: true, default: admin, admin, storage, bucket },
} as any;
