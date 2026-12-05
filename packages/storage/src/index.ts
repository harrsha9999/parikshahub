import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

/**
 * Files (photos, admit cards, answer sheet images) live in S3-compatible object storage, never in the database.
 * Locally that is SeaweedFS; the same code works against Amazon S3 or any other S3-compatible store.
 */
export interface StorageConfig {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

export interface Storage {
  bucket: string;
  ensureBucket(): Promise<void>;
  put(key: string, body: Buffer, contentType: string, metadata?: Record<string, string>): Promise<void>;
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
}

export function storageFromEnv(bucket: string): StorageConfig {
  return {
    endpoint: process.env.S3_ENDPOINT ?? "http://127.0.0.1:8333",
    accessKeyId: process.env.S3_ACCESS_KEY ?? "local-access-key",
    secretAccessKey: process.env.S3_SECRET_KEY ?? "local-secret-key",
    bucket,
  };
}

export function createStorage(config: StorageConfig): Storage {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: "us-east-1", // required by the SDK; ignored by SeaweedFS
    forcePathStyle: true, // bucket in the path (host/bucket/key), as SeaweedFS expects
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
  });
  const Bucket = config.bucket;

  return {
    bucket: Bucket,

    async ensureBucket() {
      try {
        await client.send(new HeadBucketCommand({ Bucket }));
      } catch {
        await client.send(new CreateBucketCommand({ Bucket })).catch((err: Error) => {
          // Another copy of the service may have created it a moment ago.
          if (!/BucketAlreadyExists|BucketAlreadyOwnedByYou/.test(err.name)) throw err;
        });
      }
    },

    async put(key, body, contentType, metadata) {
      await client.send(
        new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType, Metadata: metadata }),
      );
    },

    async get(key) {
      const res = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      return Buffer.from(await res.Body!.transformToByteArray());
    },

    async exists(key) {
      try {
        await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        return true;
      } catch {
        return false;
      }
    },
  };
}
