import { v2 as cloudinary } from "cloudinary";

cloudinary.config({
  cloud_name:
    process.env.CLOUDINARY_CLOUD_NAME ||
    process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME ||
    process.env.CLOUD_NAME ||
    "mq17etnb",
  // Credentials come from the environment only — never hardcode them here.
  // If unset, the SDK rejects uploads and /api/upload returns an error.
  api_key: process.env.CLOUDINARY_API_KEY || process.env.CLOUD_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET || process.env.CLOUD_API_SECRET,
  secure: true,
});

export default cloudinary;
