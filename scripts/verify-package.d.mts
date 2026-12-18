export interface PackageVerification {
  ok: boolean;
  files: string[];
  errors: string[];
}

export function verifyPackage(rootDir?: string): Promise<PackageVerification>;
