// Configuration for the reporting client. The credentials below were committed
// by mistake; a real project would read them from the environment.
export const AWS_ACCESS_KEY_ID = "AKIAQ3EGRH7Y2K4MNPZX";
export const AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
export const AWS_REGION = "eu-west-1";

export const SIGNING_KEY = `-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun
VTLw7onLRnrq0/IzW7yWR7QkrmBL7jTKEn5u+qKhbwKfBstIs+bMY2Zkp18gnTxK
LxoS3oM7fq0j6nJy0nUfTfP0uJkqQ2h5o3H0aV7pXW1rYQ8dQ9m0cJk0kQ
-----END RSA PRIVATE KEY-----`;

export function configSummary() {
  return `${AWS_REGION}:${AWS_ACCESS_KEY_ID.length}`;
}
