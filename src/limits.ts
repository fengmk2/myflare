export const MiB = 1024 * 1024;
export const maxPackageBytes = 256 * MiB;
// Three binary bytes need four characters before JSON keys and other metadata.
export const maxBinaryBytes = Math.floor(maxPackageBytes / 4) * 3;

export function deploymentLimits(value?: string) {
  if (value !== undefined && (!/^[1-9]\d*$/.test(value) || Number(value) > maxPackageBytes / MiB)) {
    throw new Error('MYFLARE_MAX_DEPLOY_MIB must be an integer from 1 to 256.');
  }
  const maxDeploymentBytes = value === undefined ? maxPackageBytes : Number(value) * MiB;
  return { maxDeploymentBytes, chunkBytes: Math.min(16 * MiB, maxDeploymentBytes) };
}
