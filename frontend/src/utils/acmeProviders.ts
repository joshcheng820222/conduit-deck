export interface AcmeProviderField {
  key: string;
  label: string;
  placeholder: string;
  required: boolean;
  secret: boolean;
}

export interface AcmeDnsProviderMeta {
  id: string;
  label: string;
  shortLabel: string;
  hint: string;
  fields: AcmeProviderField[];
}

export const ACME_DNS_PROVIDER_LIST: AcmeDnsProviderMeta[] = [
  {
    id: 'dns_cf',
    label: 'Cloudflare',
    shortLabel: 'Cloudflare',
    hint: 'API Token 至少需要 Zone:DNS:Edit（建议含 Zone:Zone:Read；否则可填 Zone ID），且域名 A 记录保持灰云（DNS only）。',
    fields: [
      {
        key: 'CF_Token',
        label: 'API Token (CF_Token)',
        placeholder: '粘贴 Cloudflare API Token',
        required: true,
        secret: true,
      },
      {
        key: 'CF_Zone_ID',
        label: 'Zone ID（可选，无 Zone:Read 权限时填写）',
        placeholder: '32 位十六进制 Zone ID（可选）',
        required: false,
        secret: false,
      },
      {
        key: 'CF_Account_ID',
        label: 'Account ID（可选）',
        placeholder: 'Cloudflare Account ID（可选）',
        required: false,
        secret: false,
      },
    ],
  },
  {
    id: 'dns_ali',
    label: '阿里云 DNS (Aliyun)',
    shortLabel: '阿里云 DNS',
    hint: '使用 RAM 子账号 AccessKey（仅授予 AliyunDNSFullAccess 权限）。',
    fields: [
      {
        key: 'Ali_Key',
        label: 'AccessKey ID (Ali_Key)',
        placeholder: 'LTAI...',
        required: true,
        secret: false,
      },
      {
        key: 'Ali_Secret',
        label: 'AccessKey Secret (Ali_Secret)',
        placeholder: '粘贴阿里云 AccessKey Secret',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'dns_tencent',
    label: '腾讯云 DNS / DNSPod (TencentCloud)',
    shortLabel: '腾讯云 DNS',
    hint: '使用腾讯云 CAM 子账号密钥（授予 QcloudDNSPodFullAccess / 域名解析权限）。',
    fields: [
      {
        key: 'Tencent_SecretId',
        label: 'SecretId (Tencent_SecretId)',
        placeholder: 'AKID...',
        required: true,
        secret: false,
      },
      {
        key: 'Tencent_SecretKey',
        label: 'SecretKey (Tencent_SecretKey)',
        placeholder: '粘贴腾讯云 SecretKey',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'dns_dp',
    label: 'DNSPod（经典 Token）',
    shortLabel: 'DNSPod',
    hint: 'DNSPod 控制台生成的传统 DNSPod Token（ID + Token）。',
    fields: [
      {
        key: 'DP_Id',
        label: 'Token ID (DP_Id)',
        placeholder: '例如 123456',
        required: true,
        secret: false,
      },
      {
        key: 'DP_Key',
        label: 'Token Key (DP_Key)',
        placeholder: '粘贴 DNSPod Token Key',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'dns_huaweicloud',
    label: '华为云 DNS (HuaweiCloud)',
    shortLabel: '华为云 DNS',
    hint: '使用华为云 IAM 访问密钥 AK / SK（具备 DNS 解析管理权限）。',
    fields: [
      {
        key: 'HUAWEICLOUD_ACCESS_KEY',
        label: 'Access Key (HUAWEICLOUD_ACCESS_KEY)',
        placeholder: '粘贴华为云 AK',
        required: true,
        secret: false,
      },
      {
        key: 'HUAWEICLOUD_SECRET_KEY',
        label: 'Secret Key (HUAWEICLOUD_SECRET_KEY)',
        placeholder: '粘贴华为云 SK',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'dns_aws',
    label: 'AWS Route 53',
    shortLabel: 'Route 53',
    hint: '使用 IAM 最小权限密钥（route53:ListHostedZones / ChangeResourceRecordSets）。',
    fields: [
      {
        key: 'AWS_ACCESS_KEY_ID',
        label: 'Access Key ID (AWS_ACCESS_KEY_ID)',
        placeholder: 'AKIA...',
        required: true,
        secret: false,
      },
      {
        key: 'AWS_SECRET_ACCESS_KEY',
        label: 'Secret Access Key (AWS_SECRET_ACCESS_KEY)',
        placeholder: '粘贴 AWS Secret Access Key',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'dns_porkbun',
    label: 'Porkbun',
    shortLabel: 'Porkbun',
    hint: '在 Porkbun 域名管理页开启 API Access 后，填入 API Key 与 Secret API Key。',
    fields: [
      {
        key: 'PORKBUN_API_KEY',
        label: 'API Key (PORKBUN_API_KEY)',
        placeholder: 'pk1_...',
        required: true,
        secret: false,
      },
      {
        key: 'PORKBUN_SECRET_API_KEY',
        label: 'Secret API Key (PORKBUN_SECRET_API_KEY)',
        placeholder: 'sk1_...',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'dns_gd',
    label: 'GoDaddy',
    shortLabel: 'GoDaddy',
    hint: '填写 GoDaddy Production API Key 与 Secret。',
    fields: [
      {
        key: 'GD_Key',
        label: 'API Key (GD_Key)',
        placeholder: '粘贴 GoDaddy Key',
        required: true,
        secret: false,
      },
      {
        key: 'GD_Secret',
        label: 'API Secret (GD_Secret)',
        placeholder: '粘贴 GoDaddy Secret',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'dns_dgon',
    label: 'DigitalOcean DNS',
    shortLabel: 'DigitalOcean',
    hint: '填写具备 DNS 读写权限的 DigitalOcean Personal Access Token。',
    fields: [
      {
        key: 'DO_API_KEY',
        label: 'API Token (DO_API_KEY)',
        placeholder: 'dop_v1_...',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'dns_namesilo',
    label: 'NameSilo',
    shortLabel: 'NameSilo',
    hint: '在 NameSilo API Manager 生成的 API Key。',
    fields: [
      {
        key: 'Namesilo_Key',
        label: 'API Key (Namesilo_Key)',
        placeholder: '粘贴 NameSilo API Key',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'dns_hetzner',
    label: 'Hetzner DNS',
    shortLabel: 'Hetzner',
    hint: '在 Hetzner DNS Console 创建的 API Token。',
    fields: [
      {
        key: 'HETZNER_Token',
        label: 'API Token (HETZNER_Token)',
        placeholder: '粘贴 Hetzner DNS Token',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'dns_vultr',
    label: 'Vultr DNS',
    shortLabel: 'Vultr',
    hint: '填写 Vultr API Key（需在访问控制中放行节点出口 IP 或允许全部）。',
    fields: [
      {
        key: 'VULTR_API_KEY',
        label: 'API Key (VULTR_API_KEY)',
        placeholder: '粘贴 Vultr API Key',
        required: true,
        secret: true,
      },
    ],
  },
];

export function getAcmeProviderMeta(id?: string | null): AcmeDnsProviderMeta {
  return (
    ACME_DNS_PROVIDER_LIST.find((p) => p.id === id) ?? ACME_DNS_PROVIDER_LIST[0]
  );
}

export function isAcmeCertMode(mode?: string | null): boolean {
  return mode === 'acme' || mode === 'acme-cf' || mode === 'acme-dns';
}
