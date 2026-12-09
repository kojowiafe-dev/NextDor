/**
 * Who may upload images to which Cloudinary folder.
 *
 * Every upload lands in the store's own Cloudinary account, under the store's
 * domain, so it is limited to the folders a role actually needs: customers can
 * only attach photos to return requests, approved vendors manage their own
 * product and shop images, and admins can upload anywhere.
 */

export type UploaderRole = "CUSTOMER" | "VENDOR_OWNER" | "VENDOR_STAFF" | "ADMIN" | "SUPER_ADMIN";

export const UPLOAD_FOLDERS = [
  "nextdor/products",
  "nextdor/vendors",
  "nextdor/avatars",
  "nextdor/categories",
  "nextdor/banners",
  "nextdor/reviews",
  "nextdor/returns",
] as const;

export type UploadFolder = (typeof UPLOAD_FOLDERS)[number];

const VENDOR_FOLDERS: ReadonlySet<string> = new Set(["nextdor/products", "nextdor/vendors"]);
const CUSTOMER_FOLDERS: ReadonlySet<string> = new Set(["nextdor/returns"]);

export function isUploadFolder(folder: unknown): folder is UploadFolder {
  return typeof folder === "string" && (UPLOAD_FOLDERS as readonly string[]).includes(folder);
}

export function canUploadTo(
  user: { role: string; vendorId?: string | null },
  folder: UploadFolder,
): boolean {
  switch (user.role) {
    case "ADMIN":
    case "SUPER_ADMIN":
      return true;
    case "VENDOR_OWNER":
    case "VENDOR_STAFF":
      // Only vendors attached to a shop; vendors can also file returns as buyers.
      return (Boolean(user.vendorId) && VENDOR_FOLDERS.has(folder)) || CUSTOMER_FOLDERS.has(folder);
    case "CUSTOMER":
      return CUSTOMER_FOLDERS.has(folder);
    default:
      return false;
  }
}
