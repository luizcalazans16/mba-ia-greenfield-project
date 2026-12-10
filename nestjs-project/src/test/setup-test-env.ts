// Tests run inside the API container: presigned URLs must target the in-network storage host.
process.env.S3_PUBLIC_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://minio:9000';
// Smallest part size S3 accepts, so multipart tests stay fast.
process.env.VIDEO_UPLOAD_PART_SIZE_BYTES = '5242880';
