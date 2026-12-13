import type { NodeView } from '../api/types';

export type GeoRegionGroup =
  | 'east_asia'
  | 'se_asia_oceania'
  | 'europe'
  | 'americas'
  | 'other';

export type GeoGranularity = 'city' | 'province' | 'country';

export interface GeoPlace {
  id: string;
  name: string;
  enName: string;
  countryCode: string;
  flag: string;
  iata?: string;
  lat: number;
  lon: number;
  regionGroup: GeoRegionGroup;
  granularity: GeoGranularity;
  /** Case-insensitive aliases (CJK substrings or ASCII tokens matched on safe boundaries). */
  aliases: string[];
  /** Case-sensitive exact ASCII tokens (for codes like IT, IN, AT, NO, BE, ID, MY, TOR, etc.). */
  exactUpperAliases?: string[];
}

export interface GeoOverride {
  placeId?: string;
  name: string;
  enName?: string;
  countryCode?: string;
  flag?: string;
  lat: number;
  lon: number;
}

export interface ResolvedNodeGeo {
  placeId: string;
  name: string;
  enName: string;
  countryCode: string;
  flag: string;
  lat: number;
  lon: number;
  source: 'override' | 'region' | 'country' | 'name';
}

export const NODE_GEO_STORAGE_KEY = 'conduit_deck_node_geo_v1';

export const GEO_PLACES: GeoPlace[] = [
  // ========================
  // China & East Asia Cities / Provinces
  // ========================
  {
    id: 'cn-shenzhen',
    name: '深圳',
    enName: 'Shenzhen',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'SZX',
    lat: 22.5431,
    lon: 114.0579,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['深圳', 'shenzhen', 'szx', 'sz'],
  },
  {
    id: 'cn-guangzhou',
    name: '广州',
    enName: 'Guangzhou',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'CAN',
    lat: 23.1291,
    lon: 113.2644,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['广州', 'guangzhou', 'canton', 'gz'],
  },
  {
    id: 'cn-dongguan',
    name: '东莞',
    enName: 'Dongguan',
    countryCode: 'CN',
    flag: '🇨🇳',
    lat: 23.0207,
    lon: 113.7518,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['东莞', 'dongguan', 'dg'],
  },
  {
    id: 'cn-foshan',
    name: '佛山',
    enName: 'Foshan',
    countryCode: 'CN',
    flag: '🇨🇳',
    lat: 23.0215,
    lon: 113.1214,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['佛山', 'foshan'],
  },
  {
    id: 'cn-shanghai',
    name: '上海',
    enName: 'Shanghai',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'PVG',
    lat: 31.2304,
    lon: 121.4737,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['上海', 'shanghai', 'sha', 'pvg', 'sh'],
  },
  {
    id: 'cn-beijing',
    name: '北京',
    enName: 'Beijing',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'PEK',
    lat: 39.9042,
    lon: 116.4074,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['北京', 'beijing', 'peking', 'pek', 'bjs', 'pkx', 'bj'],
  },
  {
    id: 'cn-hangzhou',
    name: '杭州',
    enName: 'Hangzhou',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'HGH',
    lat: 30.2741,
    lon: 120.1551,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['杭州', 'hangzhou', 'hgh', 'hz'],
  },
  {
    id: 'cn-ningbo',
    name: '宁波',
    enName: 'Ningbo',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'NGB',
    lat: 29.8683,
    lon: 121.544,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['宁波', 'ningbo', 'ngb'],
  },
  {
    id: 'cn-nanjing',
    name: '南京',
    enName: 'Nanjing',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'NKG',
    lat: 32.0603,
    lon: 118.7969,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['南京', 'nanjing', 'nkg', 'nj'],
  },
  {
    id: 'cn-suzhou',
    name: '苏州',
    enName: 'Suzhou',
    countryCode: 'CN',
    flag: '🇨🇳',
    lat: 31.299,
    lon: 120.5853,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['苏州', 'suzhou'],
  },
  {
    id: 'cn-wuhan',
    name: '武汉',
    enName: 'Wuhan',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'WUH',
    lat: 30.5928,
    lon: 114.3055,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['武汉', 'wuhan', 'wuh', 'wh'],
  },
  {
    id: 'cn-chengdu',
    name: '成都',
    enName: 'Chengdu',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'CTU',
    lat: 30.5728,
    lon: 104.0668,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['成都', 'chengdu', 'ctu', 'tfu'],
    exactUpperAliases: ['CD'],
  },
  {
    id: 'cn-chongqing',
    name: '重庆',
    enName: 'Chongqing',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'CKG',
    lat: 29.563,
    lon: 106.5516,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['重庆', 'chongqing', 'ckg'],
  },
  {
    id: 'cn-xiamen',
    name: '厦门',
    enName: 'Xiamen',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'XMN',
    lat: 24.4798,
    lon: 118.0894,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['厦门', 'xiamen', 'xmn'],
  },
  {
    id: 'cn-fuzhou',
    name: '福州',
    enName: 'Fuzhou',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'FOC',
    lat: 26.0745,
    lon: 119.2965,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['福州', 'fuzhou', 'foc'],
  },
  {
    id: 'cn-xian',
    name: '西安',
    enName: "Xi'an",
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'XIY',
    lat: 34.3416,
    lon: 108.9398,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['西安', 'xian', "xi'an", 'xiy'],
  },
  {
    id: 'cn-tianjin',
    name: '天津',
    enName: 'Tianjin',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'TSN',
    lat: 39.3434,
    lon: 117.3616,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['天津', 'tianjin', 'tsn'],
  },
  {
    id: 'cn-qingdao',
    name: '青岛',
    enName: 'Qingdao',
    countryCode: 'CN',
    flag: '🇨🇳',
    iata: 'TAO',
    lat: 36.0671,
    lon: 120.3826,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['青岛', 'qingdao', 'tao'],
  },
  {
    id: 'cn-jiangsu',
    name: '江苏',
    enName: 'Jiangsu',
    countryCode: 'CN',
    flag: '🇨🇳',
    lat: 32.0603,
    lon: 118.7969,
    regionGroup: 'east_asia',
    granularity: 'province',
    aliases: ['江苏', 'jiangsu', 'js'],
  },
  {
    id: 'cn-zhejiang',
    name: '浙江',
    enName: 'Zhejiang',
    countryCode: 'CN',
    flag: '🇨🇳',
    lat: 30.2741,
    lon: 120.1551,
    regionGroup: 'east_asia',
    granularity: 'province',
    aliases: ['浙江', 'zhejiang', 'zj'],
  },
  {
    id: 'hk-hongkong',
    name: '香港',
    enName: 'Hong Kong',
    countryCode: 'HK',
    flag: '🇭🇰',
    iata: 'HKG',
    lat: 22.3193,
    lon: 114.1694,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['香港', 'hong kong', 'hongkong', 'hkg', 'hk'],
  },
  {
    id: 'mo-macau',
    name: '澳门',
    enName: 'Macau',
    countryCode: 'MO',
    flag: '🇲🇴',
    iata: 'MFM',
    lat: 22.1987,
    lon: 113.5439,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['澳门', 'macau', 'macao', 'mfm', 'mo'],
  },
  {
    id: 'tw-taipei',
    name: '台北',
    enName: 'Taipei',
    countryCode: 'TW',
    flag: '🇹🇼',
    iata: 'TPE',
    lat: 25.033,
    lon: 121.5654,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['台北', '臺北', '台湾', '台灣', 'taipei', 'taiwan', 'tpe', 'tw'],
  },
  {
    id: 'jp-tokyo',
    name: '东京',
    enName: 'Tokyo',
    countryCode: 'JP',
    flag: '🇯🇵',
    iata: 'TYO',
    lat: 35.6762,
    lon: 139.6503,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['东京', '東京', 'tokyo', 'tyo', 'nrt', 'hnd'],
  },
  {
    id: 'jp-osaka',
    name: '大阪',
    enName: 'Osaka',
    countryCode: 'JP',
    flag: '🇯🇵',
    iata: 'KIX',
    lat: 34.6937,
    lon: 135.5023,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['大阪', 'osaka', 'kix', 'osa'],
  },
  {
    id: 'kr-seoul',
    name: '首尔',
    enName: 'Seoul',
    countryCode: 'KR',
    flag: '🇰🇷',
    iata: 'ICN',
    lat: 37.5665,
    lon: 126.978,
    regionGroup: 'east_asia',
    granularity: 'city',
    aliases: ['首尔', '首爾', 'seoul', 'icn', 'sel'],
  },

  // ========================
  // SE Asia, South Asia, Middle East & Oceania
  // ========================
  {
    id: 'sg-singapore',
    name: '新加坡',
    enName: 'Singapore',
    countryCode: 'SG',
    flag: '🇸🇬',
    iata: 'SIN',
    lat: 1.3521,
    lon: 103.8198,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['新加坡', '狮城', 'singapore', 'sgp', 'sin', 'sg'],
  },
  {
    id: 'th-bangkok',
    name: '曼谷',
    enName: 'Bangkok',
    countryCode: 'TH',
    flag: '🇹🇭',
    iata: 'BKK',
    lat: 13.7563,
    lon: 100.5018,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['曼谷', 'bangkok', 'bkk'],
  },
  {
    id: 'vn-hochiminh',
    name: '胡志明',
    enName: 'Ho Chi Minh',
    countryCode: 'VN',
    flag: '🇻🇳',
    iata: 'SGN',
    lat: 10.8231,
    lon: 106.6297,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['胡志明', '西贡', 'ho chi minh', 'hcmc', 'sgn'],
  },
  {
    id: 'vn-hanoi',
    name: '河内',
    enName: 'Hanoi',
    countryCode: 'VN',
    flag: '🇻🇳',
    iata: 'HAN',
    lat: 21.0278,
    lon: 105.8342,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['河内', 'hanoi'],
    exactUpperAliases: ['HAN'],
  },
  {
    id: 'my-kualalumpur',
    name: '吉隆坡',
    enName: 'Kuala Lumpur',
    countryCode: 'MY',
    flag: '🇲🇾',
    iata: 'KUL',
    lat: 3.139,
    lon: 101.6869,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['吉隆坡', 'kuala lumpur', 'kul'],
  },
  {
    id: 'ph-manila',
    name: '马尼拉',
    enName: 'Manila',
    countryCode: 'PH',
    flag: '🇵🇭',
    iata: 'MNL',
    lat: 14.5995,
    lon: 120.9842,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['马尼拉', 'manila', 'mnl'],
  },
  {
    id: 'id-jakarta',
    name: '雅加达',
    enName: 'Jakarta',
    countryCode: 'ID',
    flag: '🇮🇩',
    iata: 'CGK',
    lat: -6.2088,
    lon: 106.8456,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['雅加达', 'jakarta', 'cgk', 'jkt'],
  },
  {
    id: 'in-mumbai',
    name: '孟买',
    enName: 'Mumbai',
    countryCode: 'IN',
    flag: '🇮🇳',
    iata: 'BOM',
    lat: 19.076,
    lon: 72.8777,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['孟买', 'mumbai', 'bom'],
  },
  {
    id: 'in-bengaluru',
    name: '班加罗尔',
    enName: 'Bengaluru',
    countryCode: 'IN',
    flag: '🇮🇳',
    iata: 'BLR',
    lat: 12.9716,
    lon: 77.5946,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['班加罗尔', 'bengaluru', 'bangalore', 'blr'],
  },
  {
    id: 'in-delhi',
    name: '新德里',
    enName: 'New Delhi',
    countryCode: 'IN',
    flag: '🇮🇳',
    iata: 'DEL',
    lat: 28.6139,
    lon: 77.209,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['新德里', '德里', 'new delhi', 'delhi'],
    exactUpperAliases: ['DEL'],
  },
  {
    id: 'au-sydney',
    name: '悉尼',
    enName: 'Sydney',
    countryCode: 'AU',
    flag: '🇦🇺',
    iata: 'SYD',
    lat: -33.8688,
    lon: 151.2093,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['悉尼', 'sydney', 'syd'],
  },
  {
    id: 'au-melbourne',
    name: '墨尔本',
    enName: 'Melbourne',
    countryCode: 'AU',
    flag: '🇦🇺',
    iata: 'MEL',
    lat: -37.8136,
    lon: 144.9631,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['墨尔本', 'melbourne', 'mel'],
  },
  {
    id: 'au-perth',
    name: '珀斯',
    enName: 'Perth',
    countryCode: 'AU',
    flag: '🇦🇺',
    iata: 'PER',
    lat: -31.9505,
    lon: 115.8605,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['珀斯', 'perth'],
    exactUpperAliases: ['PER'],
  },
  {
    id: 'nz-auckland',
    name: '奥克兰',
    enName: 'Auckland',
    countryCode: 'NZ',
    flag: '🇳🇿',
    iata: 'AKL',
    lat: -36.8485,
    lon: 174.7633,
    regionGroup: 'se_asia_oceania',
    granularity: 'city',
    aliases: ['奥克兰', 'auckland', 'akl'],
  },
  {
    id: 'ae-dubai',
    name: '迪拜',
    enName: 'Dubai',
    countryCode: 'AE',
    flag: '🇦🇪',
    iata: 'DXB',
    lat: 25.2048,
    lon: 55.2708,
    regionGroup: 'other',
    granularity: 'city',
    aliases: ['迪拜', 'dubai', 'dxb'],
  },
  {
    id: 'tr-istanbul',
    name: '伊斯坦布尔',
    enName: 'Istanbul',
    countryCode: 'TR',
    flag: '🇹🇷',
    iata: 'IST',
    lat: 41.0082,
    lon: 28.9784,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['伊斯坦布尔', 'istanbul', 'ist'],
  },

  // ========================
  // Europe
  // ========================
  {
    id: 'it-turin',
    name: '都灵',
    enName: 'Turin',
    countryCode: 'IT',
    flag: '🇮🇹',
    iata: 'TRN',
    lat: 45.0703,
    lon: 7.6869,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['都灵', 'turin', 'torino', 'trn'],
  },
  {
    id: 'it-milan',
    name: '米兰',
    enName: 'Milan',
    countryCode: 'IT',
    flag: '🇮🇹',
    iata: 'MXP',
    lat: 45.4642,
    lon: 9.19,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['米兰', 'milan', 'milano', 'mxp', 'mil'],
  },
  {
    id: 'it-rome',
    name: '罗马',
    enName: 'Rome',
    countryCode: 'IT',
    flag: '🇮🇹',
    iata: 'FCO',
    lat: 41.9028,
    lon: 12.4964,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['罗马', 'rome', 'roma', 'fco'],
  },
  {
    id: 'de-frankfurt',
    name: '法兰克福',
    enName: 'Frankfurt',
    countryCode: 'DE',
    flag: '🇩🇪',
    iata: 'FRA',
    lat: 50.1109,
    lon: 8.6821,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['法兰克福', 'frankfurt', 'fra'],
  },
  {
    id: 'de-berlin',
    name: '柏林',
    enName: 'Berlin',
    countryCode: 'DE',
    flag: '🇩🇪',
    iata: 'BER',
    lat: 52.52,
    lon: 13.405,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['柏林', 'berlin', 'ber'],
  },
  {
    id: 'de-munich',
    name: '慕尼黑',
    enName: 'Munich',
    countryCode: 'DE',
    flag: '🇩🇪',
    iata: 'MUC',
    lat: 48.1351,
    lon: 11.582,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['慕尼黑', 'munich', 'munchen', 'muenchen', 'muc'],
  },
  {
    id: 'de-nuremberg',
    name: '纽伦堡',
    enName: 'Nuremberg',
    countryCode: 'DE',
    flag: '🇩🇪',
    iata: 'NUE',
    lat: 49.4521,
    lon: 11.0767,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['纽伦堡', 'nuremberg', 'nuernberg', 'nue'],
  },
  {
    id: 'gb-london',
    name: '伦敦',
    enName: 'London',
    countryCode: 'GB',
    flag: '🇬🇧',
    iata: 'LON',
    lat: 51.5074,
    lon: -0.1278,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['伦敦', 'london', 'lhr', 'lon'],
  },
  {
    id: 'nl-amsterdam',
    name: '阿姆斯特丹',
    enName: 'Amsterdam',
    countryCode: 'NL',
    flag: '🇳🇱',
    iata: 'AMS',
    lat: 52.3676,
    lon: 4.9041,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['阿姆斯特丹', 'amsterdam', 'ams'],
  },
  {
    id: 'fr-paris',
    name: '巴黎',
    enName: 'Paris',
    countryCode: 'FR',
    flag: '🇫🇷',
    iata: 'CDG',
    lat: 48.8566,
    lon: 2.3522,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['巴黎', 'paris', 'cdg', 'par'],
  },
  {
    id: 'fr-marseille',
    name: '马赛',
    enName: 'Marseille',
    countryCode: 'FR',
    flag: '🇫🇷',
    iata: 'MRS',
    lat: 43.2965,
    lon: 5.3698,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['马赛', 'marseille', 'mrs'],
  },
  {
    id: 'at-vienna',
    name: '维也纳',
    enName: 'Vienna',
    countryCode: 'AT',
    flag: '🇦🇹',
    iata: 'VIE',
    lat: 48.2082,
    lon: 16.3738,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['维也纳', 'vienna', 'wien', 'vie'],
  },
  {
    id: 'ch-zurich',
    name: '苏黎世',
    enName: 'Zurich',
    countryCode: 'CH',
    flag: '🇨🇭',
    iata: 'ZRH',
    lat: 47.3769,
    lon: 8.5417,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['苏黎世', 'zurich', 'zuerich', 'zrh'],
  },
  {
    id: 'se-stockholm',
    name: '斯德哥尔摩',
    enName: 'Stockholm',
    countryCode: 'SE',
    flag: '🇸🇪',
    iata: 'ARN',
    lat: 59.3293,
    lon: 18.0686,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['斯德哥尔摩', 'stockholm', 'arn', 'sto'],
  },
  {
    id: 'pl-warsaw',
    name: '华沙',
    enName: 'Warsaw',
    countryCode: 'PL',
    flag: '🇵🇱',
    iata: 'WAW',
    lat: 52.2297,
    lon: 21.0122,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['华沙', 'warsaw', 'warszawa', 'waw'],
  },
  {
    id: 'es-madrid',
    name: '马德里',
    enName: 'Madrid',
    countryCode: 'ES',
    flag: '🇪🇸',
    iata: 'MAD',
    lat: 40.4168,
    lon: -3.7038,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['马德里', 'madrid'],
    exactUpperAliases: ['MAD'],
  },
  {
    id: 'es-barcelona',
    name: '巴塞罗那',
    enName: 'Barcelona',
    countryCode: 'ES',
    flag: '🇪🇸',
    iata: 'BCN',
    lat: 41.3874,
    lon: 2.1686,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['巴塞罗那', 'barcelona', 'bcn'],
  },
  {
    id: 'ru-moscow',
    name: '莫斯科',
    enName: 'Moscow',
    countryCode: 'RU',
    flag: '🇷🇺',
    iata: 'MOW',
    lat: 55.7558,
    lon: 37.6173,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['莫斯科', 'moscow', 'moskva', 'mow', 'svo', 'dme'],
  },
  {
    id: 'ru-stpetersburg',
    name: '圣彼得堡',
    enName: 'St. Petersburg',
    countryCode: 'RU',
    flag: '🇷🇺',
    iata: 'LED',
    lat: 59.9311,
    lon: 30.3609,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['圣彼得堡', 'st petersburg', 'saint petersburg', 'spb'],
    exactUpperAliases: ['LED'],
  },
  {
    id: 'fi-helsinki',
    name: '赫尔辛基',
    enName: 'Helsinki',
    countryCode: 'FI',
    flag: '🇫🇮',
    iata: 'HEL',
    lat: 60.1699,
    lon: 24.9384,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['赫尔辛基', 'helsinki', 'hel'],
  },
  {
    id: 'ie-dublin',
    name: '都柏林',
    enName: 'Dublin',
    countryCode: 'IE',
    flag: '🇮🇪',
    iata: 'DUB',
    lat: 53.3498,
    lon: -6.2603,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['都柏林', 'dublin', 'dub'],
  },
  {
    id: 'be-brussels',
    name: '布鲁塞尔',
    enName: 'Brussels',
    countryCode: 'BE',
    flag: '🇧🇪',
    iata: 'BRU',
    lat: 50.8503,
    lon: 4.3517,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['布鲁塞尔', 'brussels', 'bruxelles', 'bru'],
  },
  {
    id: 'lu-luxembourg',
    name: '卢森堡',
    enName: 'Luxembourg',
    countryCode: 'LU',
    flag: '🇱🇺',
    iata: 'LUX',
    lat: 49.6116,
    lon: 6.1319,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['卢森堡', 'luxembourg', 'lux'],
  },
  {
    id: 'dk-copenhagen',
    name: '哥本哈根',
    enName: 'Copenhagen',
    countryCode: 'DK',
    flag: '🇩🇰',
    iata: 'CPH',
    lat: 55.6761,
    lon: 12.5683,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['哥本哈根', 'copenhagen', 'cph'],
  },
  {
    id: 'no-oslo',
    name: '奥斯陆',
    enName: 'Oslo',
    countryCode: 'NO',
    flag: '🇳🇴',
    iata: 'OSL',
    lat: 59.9139,
    lon: 10.7522,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['奥斯陆', 'oslo', 'osl'],
  },
  {
    id: 'cz-prague',
    name: '布拉格',
    enName: 'Prague',
    countryCode: 'CZ',
    flag: '🇨🇿',
    iata: 'PRG',
    lat: 50.0755,
    lon: 14.4378,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['布拉格', 'prague', 'praha', 'prg'],
  },
  {
    id: 'hu-budapest',
    name: '布达佩斯',
    enName: 'Budapest',
    countryCode: 'HU',
    flag: '🇭🇺',
    iata: 'BUD',
    lat: 47.4979,
    lon: 19.0402,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['布达佩斯', 'budapest', 'bud'],
  },
  {
    id: 'ro-bucharest',
    name: '布加勒斯特',
    enName: 'Bucharest',
    countryCode: 'RO',
    flag: '🇷🇴',
    iata: 'OTP',
    lat: 44.4268,
    lon: 26.1025,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['布加勒斯特', 'bucharest', 'bucuresti', 'otp'],
  },
  {
    id: 'bg-sofia',
    name: '索非亚',
    enName: 'Sofia',
    countryCode: 'BG',
    flag: '🇧🇬',
    iata: 'SOF',
    lat: 42.6977,
    lon: 23.3219,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['索非亚', '索菲亚', 'sofia', 'sof'],
  },
  {
    id: 'gr-athens',
    name: '雅典',
    enName: 'Athens',
    countryCode: 'GR',
    flag: '🇬🇷',
    iata: 'ATH',
    lat: 37.9838,
    lon: 23.7275,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['雅典', 'athens', 'ath'],
  },
  {
    id: 'pt-lisbon',
    name: '里斯本',
    enName: 'Lisbon',
    countryCode: 'PT',
    flag: '🇵🇹',
    iata: 'LIS',
    lat: 38.7223,
    lon: -9.1393,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['里斯本', 'lisbon', 'lisboa', 'lis'],
  },
  {
    id: 'ee-tallinn',
    name: '塔林',
    enName: 'Tallinn',
    countryCode: 'EE',
    flag: '🇪🇪',
    iata: 'TLL',
    lat: 59.437,
    lon: 24.7536,
    regionGroup: 'europe',
    granularity: 'city',
    aliases: ['塔林', 'tallinn', 'tll'],
  },

  // ========================
  // Americas & Africa
  // ========================
  {
    id: 'us-losangeles',
    name: '洛杉矶',
    enName: 'Los Angeles',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'LAX',
    lat: 34.0522,
    lon: -118.2437,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['洛杉矶', 'los angeles', 'losangeles', 'lax', 'la'],
  },
  {
    id: 'us-sanjose',
    name: '圣何塞',
    enName: 'San Jose',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'SJC',
    lat: 37.3382,
    lon: -121.8863,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['圣何塞', '硅谷', '圣克拉拉', 'san jose', 'sanjose', 'silicon valley', 'santa clara', 'sjc'],
  },
  {
    id: 'us-sanfrancisco',
    name: '旧金山',
    enName: 'San Francisco',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'SFO',
    lat: 37.7749,
    lon: -122.4194,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['旧金山', '三藩市', 'san francisco', 'sfo', 'sf'],
  },
  {
    id: 'us-seattle',
    name: '西雅图',
    enName: 'Seattle',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'SEA',
    lat: 47.6062,
    lon: -122.3321,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['西雅图', 'seattle', 'sea'],
  },
  {
    id: 'us-phoenix',
    name: '凤凰城',
    enName: 'Phoenix',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'PHX',
    lat: 33.4484,
    lon: -112.074,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['凤凰城', '菲尼克斯', 'phoenix', 'phx'],
  },
  {
    id: 'us-dallas',
    name: '达拉斯',
    enName: 'Dallas',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'DFW',
    lat: 32.7767,
    lon: -96.797,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['达拉斯', 'dallas', 'dfw', 'dal'],
  },
  {
    id: 'us-chicago',
    name: '芝加哥',
    enName: 'Chicago',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'ORD',
    lat: 41.8781,
    lon: -87.6298,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['芝加哥', 'chicago', 'ord', 'chi'],
  },
  {
    id: 'us-newyork',
    name: '纽约',
    enName: 'New York',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'NYC',
    lat: 40.7128,
    lon: -74.006,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['纽约', '新泽西', 'new york', 'newyork', 'newark', 'nyc', 'jfk', 'ewr', 'ny'],
  },
  {
    id: 'us-ashburn',
    name: '阿什本',
    enName: 'Ashburn',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'IAD',
    lat: 39.0438,
    lon: -77.4874,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['阿什本', '华盛顿', 'ashburn', 'virginia', 'washington', 'iad'],
  },
  {
    id: 'us-miami',
    name: '迈阿密',
    enName: 'Miami',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'MIA',
    lat: 25.7617,
    lon: -80.1918,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['迈阿密', 'miami', 'mia'],
  },
  {
    id: 'us-atlanta',
    name: '亚特兰大',
    enName: 'Atlanta',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'ATL',
    lat: 33.749,
    lon: -84.388,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['亚特兰大', 'atlanta', 'atl'],
  },
  {
    id: 'us-denver',
    name: '丹佛',
    enName: 'Denver',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'DEN',
    lat: 39.7392,
    lon: -104.9903,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['丹佛', 'denver'],
    exactUpperAliases: ['DEN'],
  },
  {
    id: 'us-lasvegas',
    name: '拉斯维加斯',
    enName: 'Las Vegas',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'LAS',
    lat: 36.1699,
    lon: -115.1398,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['拉斯维加斯', 'las vegas', 'lasvegas', 'las'],
  },
  {
    id: 'us-saltlakecity',
    name: '盐湖城',
    enName: 'Salt Lake City',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'SLC',
    lat: 40.7608,
    lon: -111.891,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['盐湖城', 'salt lake', 'slc'],
  },
  {
    id: 'us-honolulu',
    name: '檀香山',
    enName: 'Honolulu',
    countryCode: 'US',
    flag: '🇺🇸',
    iata: 'HNL',
    lat: 21.3069,
    lon: -157.8583,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['檀香山', '夏威夷', 'honolulu', 'hawaii', 'hnl'],
  },
  {
    id: 'ca-toronto',
    name: '多伦多',
    enName: 'Toronto',
    countryCode: 'CA',
    flag: '🇨🇦',
    iata: 'YYZ',
    lat: 43.6532,
    lon: -79.3832,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['多伦多', 'toronto', 'yyz'],
    exactUpperAliases: ['TOR'],
  },
  {
    id: 'ca-vancouver',
    name: '温哥华',
    enName: 'Vancouver',
    countryCode: 'CA',
    flag: '🇨🇦',
    iata: 'YVR',
    lat: 49.2827,
    lon: -123.1207,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['温哥华', 'vancouver', 'yvr'],
    exactUpperAliases: ['VAN'],
  },
  {
    id: 'ca-montreal',
    name: '蒙特利尔',
    enName: 'Montreal',
    countryCode: 'CA',
    flag: '🇨🇦',
    iata: 'YUL',
    lat: 45.5017,
    lon: -73.5673,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['蒙特利尔', 'montreal', 'yul'],
  },
  {
    id: 'br-saopaulo',
    name: '圣保罗',
    enName: 'Sao Paulo',
    countryCode: 'BR',
    flag: '🇧🇷',
    iata: 'GRU',
    lat: -23.5505,
    lon: -46.6333,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['圣保罗', 'sao paulo', 'são paulo', 'saopaulo', 'gru', 'sao'],
  },
  {
    id: 'mx-mexicocity',
    name: '墨西哥城',
    enName: 'Mexico City',
    countryCode: 'MX',
    flag: '🇲🇽',
    iata: 'MEX',
    lat: 19.4326,
    lon: -99.1332,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['墨西哥城', 'mexico city', 'mex'],
  },
  {
    id: 'cl-santiago',
    name: '圣地亚哥',
    enName: 'Santiago',
    countryCode: 'CL',
    flag: '🇨🇱',
    iata: 'SCL',
    lat: -33.4489,
    lon: -70.6693,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['圣地亚哥', 'santiago', 'scl'],
  },
  {
    id: 'ar-buenosaires',
    name: '布宜诺斯艾利斯',
    enName: 'Buenos Aires',
    countryCode: 'AR',
    flag: '🇦🇷',
    iata: 'EZE',
    lat: -34.6037,
    lon: -58.3816,
    regionGroup: 'americas',
    granularity: 'city',
    aliases: ['布宜诺斯艾利斯', 'buenos aires', 'eze'],
  },
  {
    id: 'za-johannesburg',
    name: '约翰内斯堡',
    enName: 'Johannesburg',
    countryCode: 'ZA',
    flag: '🇿🇦',
    iata: 'JNB',
    lat: -26.2041,
    lon: 28.0473,
    regionGroup: 'other',
    granularity: 'city',
    aliases: ['约翰内斯堡', 'johannesburg', 'jnb'],
  },

  // ========================
  // Country Fallbacks (lower priority than cities/provinces)
  // ========================
  {
    id: 'country-cn',
    name: '中国',
    enName: 'China',
    countryCode: 'CN',
    flag: '🇨🇳',
    lat: 35.8617,
    lon: 104.1954,
    regionGroup: 'east_asia',
    granularity: 'country',
    aliases: ['中国', 'china', 'chn', 'cn'],
  },
  {
    id: 'country-jp',
    name: '日本',
    enName: 'Japan',
    countryCode: 'JP',
    flag: '🇯🇵',
    lat: 35.6762,
    lon: 139.6503,
    regionGroup: 'east_asia',
    granularity: 'country',
    aliases: ['日本', 'japan', 'jpn', 'jp'],
  },
  {
    id: 'country-kr',
    name: '韩国',
    enName: 'South Korea',
    countryCode: 'KR',
    flag: '🇰🇷',
    lat: 37.5665,
    lon: 126.978,
    regionGroup: 'east_asia',
    granularity: 'country',
    aliases: ['韩国', '南韩', 'korea', 'kor', 'kr'],
  },
  {
    id: 'country-us',
    name: '美国',
    enName: 'United States',
    countryCode: 'US',
    flag: '🇺🇸',
    lat: 37.0902,
    lon: -95.7129,
    regionGroup: 'americas',
    granularity: 'country',
    aliases: ['美国', '美西', '美东', 'united states', 'usa', 'us'],
  },
  {
    id: 'country-gb',
    name: '英国',
    enName: 'United Kingdom',
    countryCode: 'GB',
    flag: '🇬🇧',
    lat: 51.5074,
    lon: -0.1278,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['英国', 'united kingdom', 'britain', 'england', 'uk', 'gbr', 'gb'],
  },
  {
    id: 'country-de',
    name: '德国',
    enName: 'Germany',
    countryCode: 'DE',
    flag: '🇩🇪',
    lat: 50.1109,
    lon: 8.6821,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['德国', 'germany', 'deutschland', 'deu', 'de'],
  },
  {
    id: 'country-fr',
    name: '法国',
    enName: 'France',
    countryCode: 'FR',
    flag: '🇫🇷',
    lat: 48.8566,
    lon: 2.3522,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['法国', 'france', 'fra', 'fr'],
  },
  {
    id: 'country-nl',
    name: '荷兰',
    enName: 'Netherlands',
    countryCode: 'NL',
    flag: '🇳🇱',
    lat: 52.3676,
    lon: 4.9041,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['荷兰', 'netherlands', 'holland', 'nld', 'nl'],
  },
  {
    id: 'country-it',
    name: '意大利',
    enName: 'Italy',
    countryCode: 'IT',
    flag: '🇮🇹',
    lat: 41.9028,
    lon: 12.4964,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['意大利', 'italy', 'italia', 'ita'],
    exactUpperAliases: ['IT'],
  },
  {
    id: 'country-ch',
    name: '瑞士',
    enName: 'Switzerland',
    countryCode: 'CH',
    flag: '🇨🇭',
    lat: 47.3769,
    lon: 8.5417,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['瑞士', 'switzerland', 'swiss', 'che', 'ch'],
  },
  {
    id: 'country-at',
    name: '奥地利',
    enName: 'Austria',
    countryCode: 'AT',
    flag: '🇦🇹',
    lat: 48.2082,
    lon: 16.3738,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['奥地利', 'austria', 'aut'],
    exactUpperAliases: ['AT'],
  },
  {
    id: 'country-se',
    name: '瑞典',
    enName: 'Sweden',
    countryCode: 'SE',
    flag: '🇸🇪',
    lat: 59.3293,
    lon: 18.0686,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['瑞典', 'sweden', 'swe', 'se'],
  },
  {
    id: 'country-fi',
    name: '芬兰',
    enName: 'Finland',
    countryCode: 'FI',
    flag: '🇫🇮',
    lat: 60.1699,
    lon: 24.9384,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['芬兰', 'finland', 'fin', 'fi'],
  },
  {
    id: 'country-no',
    name: '挪威',
    enName: 'Norway',
    countryCode: 'NO',
    flag: '🇳🇴',
    lat: 59.9139,
    lon: 10.7522,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['挪威', 'norway', 'nor'],
    exactUpperAliases: ['NO'],
  },
  {
    id: 'country-dk',
    name: '丹麦',
    enName: 'Denmark',
    countryCode: 'DK',
    flag: '🇩🇰',
    lat: 55.6761,
    lon: 12.5683,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['丹麦', 'denmark', 'dnk', 'dk'],
  },
  {
    id: 'country-pl',
    name: '波兰',
    enName: 'Poland',
    countryCode: 'PL',
    flag: '🇵🇱',
    lat: 52.2297,
    lon: 21.0122,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['波兰', 'poland', 'polska', 'pol', 'pl'],
  },
  {
    id: 'country-es',
    name: '西班牙',
    enName: 'Spain',
    countryCode: 'ES',
    flag: '🇪🇸',
    lat: 40.4168,
    lon: -3.7038,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['西班牙', 'spain', 'espana', 'esp', 'es'],
  },
  {
    id: 'country-pt',
    name: '葡萄牙',
    enName: 'Portugal',
    countryCode: 'PT',
    flag: '🇵🇹',
    lat: 38.7223,
    lon: -9.1393,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['葡萄牙', 'portugal', 'prt', 'pt'],
  },
  {
    id: 'country-ie',
    name: '爱尔兰',
    enName: 'Ireland',
    countryCode: 'IE',
    flag: '🇮🇪',
    lat: 53.3498,
    lon: -6.2603,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['爱尔兰', 'ireland', 'irl', 'ie'],
  },
  {
    id: 'country-be',
    name: '比利时',
    enName: 'Belgium',
    countryCode: 'BE',
    flag: '🇧🇪',
    lat: 50.8503,
    lon: 4.3517,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['比利时', 'belgium', 'bel'],
    exactUpperAliases: ['BE'],
  },
  {
    id: 'country-lu',
    name: '卢森堡',
    enName: 'Luxembourg',
    countryCode: 'LU',
    flag: '🇱🇺',
    lat: 49.6116,
    lon: 6.1319,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['lu'],
  },
  {
    id: 'country-cz',
    name: '捷克',
    enName: 'Czechia',
    countryCode: 'CZ',
    flag: '🇨🇿',
    lat: 50.0755,
    lon: 14.4378,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['捷克', 'czech', 'czechia', 'cze', 'cz'],
  },
  {
    id: 'country-hu',
    name: '匈牙利',
    enName: 'Hungary',
    countryCode: 'HU',
    flag: '🇭🇺',
    lat: 47.4979,
    lon: 19.0402,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['匈牙利', 'hungary', 'hun', 'hu'],
  },
  {
    id: 'country-ro',
    name: '罗马尼亚',
    enName: 'Romania',
    countryCode: 'RO',
    flag: '🇷🇴',
    lat: 44.4268,
    lon: 26.1025,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['罗马尼亚', 'romania', 'rou', 'ro'],
  },
  {
    id: 'country-bg',
    name: '保加利亚',
    enName: 'Bulgaria',
    countryCode: 'BG',
    flag: '🇧🇬',
    lat: 42.6977,
    lon: 23.3219,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['保加利亚', 'bulgaria', 'bgr', 'bg'],
  },
  {
    id: 'country-gr',
    name: '希腊',
    enName: 'Greece',
    countryCode: 'GR',
    flag: '🇬🇷',
    lat: 37.9838,
    lon: 23.7275,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['希腊', 'greece', 'grc', 'gr'],
  },
  {
    id: 'country-ru',
    name: '俄罗斯',
    enName: 'Russia',
    countryCode: 'RU',
    flag: '🇷🇺',
    lat: 55.7558,
    lon: 37.6173,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['俄罗斯', '俄国', 'russia', 'rus', 'ru'],
  },
  {
    id: 'country-ua',
    name: '乌克兰',
    enName: 'Ukraine',
    countryCode: 'UA',
    flag: '🇺🇦',
    lat: 50.4501,
    lon: 30.5234,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['乌克兰', 'ukraine', 'ukr', 'ua'],
  },
  {
    id: 'country-tr',
    name: '土耳其',
    enName: 'Turkey',
    countryCode: 'TR',
    flag: '🇹🇷',
    lat: 41.0082,
    lon: 28.9784,
    regionGroup: 'europe',
    granularity: 'country',
    aliases: ['土耳其', 'turkey', 'turkiye', 'tur', 'tr'],
  },
  {
    id: 'country-th',
    name: '泰国',
    enName: 'Thailand',
    countryCode: 'TH',
    flag: '🇹🇭',
    lat: 13.7563,
    lon: 100.5018,
    regionGroup: 'se_asia_oceania',
    granularity: 'country',
    aliases: ['泰国', 'thailand', 'tha', 'th'],
  },
  {
    id: 'country-vn',
    name: '越南',
    enName: 'Vietnam',
    countryCode: 'VN',
    flag: '🇻🇳',
    lat: 10.8231,
    lon: 106.6297,
    regionGroup: 'se_asia_oceania',
    granularity: 'country',
    aliases: ['越南', 'vietnam', 'vnm', 'vn'],
  },
  {
    id: 'country-my',
    name: '马来西亚',
    enName: 'Malaysia',
    countryCode: 'MY',
    flag: '🇲🇾',
    lat: 3.139,
    lon: 101.6869,
    regionGroup: 'se_asia_oceania',
    granularity: 'country',
    aliases: ['马来西亚', '大马', 'malaysia', 'mys'],
    exactUpperAliases: ['MY'],
  },
  {
    id: 'country-ph',
    name: '菲律宾',
    enName: 'Philippines',
    countryCode: 'PH',
    flag: '🇵🇭',
    lat: 14.5995,
    lon: 120.9842,
    regionGroup: 'se_asia_oceania',
    granularity: 'country',
    aliases: ['菲律宾', 'philippines', 'phl', 'ph'],
  },
  {
    id: 'country-id',
    name: '印度尼西亚',
    enName: 'Indonesia',
    countryCode: 'ID',
    flag: '🇮🇩',
    lat: -6.2088,
    lon: 106.8456,
    regionGroup: 'se_asia_oceania',
    granularity: 'country',
    aliases: ['印度尼西亚', '印尼', 'indonesia', 'idn'],
    exactUpperAliases: ['ID'],
  },
  {
    id: 'country-in',
    name: '印度',
    enName: 'India',
    countryCode: 'IN',
    flag: '🇮🇳',
    lat: 19.076,
    lon: 72.8777,
    regionGroup: 'se_asia_oceania',
    granularity: 'country',
    aliases: ['印度', 'india', 'ind'],
    exactUpperAliases: ['IN'],
  },
  {
    id: 'country-au',
    name: '澳大利亚',
    enName: 'Australia',
    countryCode: 'AU',
    flag: '🇦🇺',
    lat: -33.8688,
    lon: 151.2093,
    regionGroup: 'se_asia_oceania',
    granularity: 'country',
    aliases: ['澳大利亚', '澳洲', 'australia', 'aus', 'au'],
  },
  {
    id: 'country-nz',
    name: '新西兰',
    enName: 'New Zealand',
    countryCode: 'NZ',
    flag: '🇳🇿',
    lat: -36.8485,
    lon: 174.7633,
    regionGroup: 'se_asia_oceania',
    granularity: 'country',
    aliases: ['新西兰', 'new zealand', 'nzl', 'nz'],
  },
  {
    id: 'country-ca',
    name: '加拿大',
    enName: 'Canada',
    countryCode: 'CA',
    flag: '🇨🇦',
    lat: 43.6532,
    lon: -79.3832,
    regionGroup: 'americas',
    granularity: 'country',
    aliases: ['加拿大', 'canada', 'ca'],
    exactUpperAliases: ['CAN'],
  },
  {
    id: 'country-br',
    name: '巴西',
    enName: 'Brazil',
    countryCode: 'BR',
    flag: '🇧🇷',
    lat: -23.5505,
    lon: -46.6333,
    regionGroup: 'americas',
    granularity: 'country',
    aliases: ['巴西', 'brazil', 'brasil', 'bra', 'br'],
  },
  {
    id: 'country-mx',
    name: '墨西哥',
    enName: 'Mexico',
    countryCode: 'MX',
    flag: '🇲🇽',
    lat: 19.4326,
    lon: -99.1332,
    regionGroup: 'americas',
    granularity: 'country',
    aliases: ['墨西哥', 'mexico', 'mex', 'mx'],
  },
  {
    id: 'country-ar',
    name: '阿根廷',
    enName: 'Argentina',
    countryCode: 'AR',
    flag: '🇦🇷',
    lat: -34.6037,
    lon: -58.3816,
    regionGroup: 'americas',
    granularity: 'country',
    aliases: ['阿根廷', 'argentina', 'arg', 'ar'],
  },
  {
    id: 'country-cl',
    name: '智利',
    enName: 'Chile',
    countryCode: 'CL',
    flag: '🇨🇱',
    lat: -33.4489,
    lon: -70.6693,
    regionGroup: 'americas',
    granularity: 'country',
    aliases: ['智利', 'chile', 'chl', 'cl'],
  },
  {
    id: 'country-co',
    name: '哥伦比亚',
    enName: 'Colombia',
    countryCode: 'CO',
    flag: '🇨🇴',
    lat: 4.711,
    lon: -74.0721,
    regionGroup: 'americas',
    granularity: 'country',
    aliases: ['哥伦比亚', 'colombia', 'col', 'co'],
  },
  {
    id: 'country-ae',
    name: '阿联酋',
    enName: 'UAE',
    countryCode: 'AE',
    flag: '🇦🇪',
    lat: 25.2048,
    lon: 55.2708,
    regionGroup: 'other',
    granularity: 'country',
    aliases: ['阿联酋', 'uae', 'ae'],
  },
  {
    id: 'country-sa',
    name: '沙特',
    enName: 'Saudi Arabia',
    countryCode: 'SA',
    flag: '🇸🇦',
    lat: 24.7136,
    lon: 46.6753,
    regionGroup: 'other',
    granularity: 'country',
    aliases: ['沙特', 'saudi', 'sau', 'sa'],
  },
  {
    id: 'country-il',
    name: '以色列',
    enName: 'Israel',
    countryCode: 'IL',
    flag: '🇮🇱',
    lat: 32.0853,
    lon: 34.7818,
    regionGroup: 'other',
    granularity: 'country',
    aliases: ['以色列', 'israel', 'isr', 'il'],
  },
  {
    id: 'country-za',
    name: '南非',
    enName: 'South Africa',
    countryCode: 'ZA',
    flag: '🇿🇦',
    lat: -26.2041,
    lon: 28.0473,
    regionGroup: 'other',
    granularity: 'country',
    aliases: ['南非', 'south africa', 'zaf', 'za'],
  },
  {
    id: 'country-kz',
    name: '哈萨克斯坦',
    enName: 'Kazakhstan',
    countryCode: 'KZ',
    flag: '🇰🇿',
    lat: 43.222,
    lon: 76.8512,
    regionGroup: 'other',
    granularity: 'country',
    aliases: ['哈萨克斯坦', 'kazakhstan', 'kaz', 'kz'],
  },
];

export const PRESET_CITIES: GeoPlace[] = GEO_PLACES.filter(
  (p) => p.granularity === 'city' || p.granularity === 'province',
);

interface CompiledAlias {
  place: GeoPlace;
  len: number;
  kind: 'cjk' | 'ci_ascii' | 'exact_upper';
  literal?: string;
  regex?: RegExp;
}

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const IPV6_RE = /^[0-9a-f:]+$/i;
const QUOTA_TOKEN_RE = /(?<!\d)\d+(?:\.\d+)?\s*(?:gbps|mbps|kbps|tb|gb|mb|kb)(?![a-z0-9])/gi;
const LINE_TECH_TOKEN_RE = /(?<![a-z0-9])(?:cn2(?:\s*-?\s*gia)?|cmin2|iplc|iepl|gia)(?![a-z])/gi;
const CJK_RE = /[\u4e00-\u9fff]/;

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const COMPILED_BY_GRANULARITY: Record<GeoGranularity, CompiledAlias[]> = {
  city: [],
  province: [],
  country: [],
};

const PLACE_BY_COUNTRY_CODE = new Map<string, GeoPlace>();

for (const place of GEO_PLACES) {
  const cc = place.countryCode.toUpperCase();
  const existing = PLACE_BY_COUNTRY_CODE.get(cc);
  if (!existing || (existing.granularity !== 'country' && place.granularity === 'country')) {
    PLACE_BY_COUNTRY_CODE.set(cc, place);
  }
}

const FLAG_EMOJI_RE = /[\u{1F1E6}-\u{1F1FF}]{2}/u;

function matchFlagEmoji(text: string): GeoPlace | null {
  const m = FLAG_EMOJI_RE.exec(text);
  if (!m) return null;
  const chars = [...m[0]];
  if (chars.length < 2) return null;
  const c0 = chars[0].codePointAt(0);
  const c1 = chars[1].codePointAt(0);
  if (c0 === undefined || c1 === undefined) return null;
  const iso =
    String.fromCharCode(65 + (c0 - 0x1f1e6)) + String.fromCharCode(65 + (c1 - 0x1f1e6));
  return PLACE_BY_COUNTRY_CODE.get(iso) ?? null;
}

function parseIpv4Octets(raw: string): number[] | null {
  if (!IPV4_RE.test(raw)) return null;
  const parts = raw.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return parts;
}

function isLoopbackOrLinkLocalIpv4Octets(parts: number[]): boolean {
  const [a, b] = parts;
  return a === 0 || a === 127 || (a === 169 && b === 254);
}

function isPrivateOrLoopbackIpv4Octets(parts: number[]): boolean {
  const [a, b] = parts;
  if (isLoopbackOrLinkLocalIpv4Octets(parts)) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Side(side: string, allowEmbeddedIpv4AtEnd: boolean): number[] | null {
  if (!side) return [];
  const tokens = side.split(':');
  const out: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) return null;
    if (allowEmbeddedIpv4AtEnd && i === tokens.length - 1 && tok.includes('.')) {
      const octets = parseIpv4Octets(tok);
      if (!octets) return null;
      out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
    } else if (/^[0-9a-f]{1,4}$/i.test(tok)) {
      out.push(parseInt(tok, 16));
    } else {
      return null;
    }
  }
  return out;
}

function parseIpv6Hextets(raw: string): number[] | null {
  const unbracketed = raw.trim().replace(/^\[|\]$/g, '').toLowerCase();
  const zoneIdx = unbracketed.indexOf('%');
  const candidate = zoneIdx >= 0 ? unbracketed.slice(0, zoneIdx) : unbracketed;
  if (!candidate.includes(':')) return null;

  const pieces = candidate.split('::');
  if (pieces.length > 2) return null;

  if (pieces.length === 2) {
    const left = parseIpv6Side(pieces[0], false);
    const right = parseIpv6Side(pieces[1], true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...Array<number>(missing).fill(0), ...right];
  }

  const hextets = parseIpv6Side(pieces[0], true);
  if (!hextets || hextets.length !== 8) return null;
  return hextets;
}

function ipv4EmbeddedInIpv6(h: number[]): number[] | null {
  const isV4Mapped =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
  const isV4Compat =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  if (!isV4Mapped && !isV4Compat) return null;
  return [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff];
}

/**
 * Returns true when `host` is a loopback, unspecified, link-local, or multicast literal
 * (still allowing RFC1918/ULA internal VPC addresses used between managed nodes).
 */
export function isLoopbackOrLinkLocalHost(host: string): boolean {
  const normalized = host.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!normalized || normalized === 'localhost') {
    return true;
  }
  const v4 = parseIpv4Octets(normalized);
  if (v4) {
    return isLoopbackOrLinkLocalIpv4Octets(v4);
  }
  const v6 = parseIpv6Hextets(normalized);
  if (v6) {
    if (v6.every((g) => g === 0)) return true;
    if (v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1) return true;
    if ((v6[0] & 0xffc0) === 0xfe80) return true;
    if ((v6[0] & 0xff00) === 0xff00) return true;
    const embedded = ipv4EmbeddedInIpv6(v6);
    if (embedded) {
      return isLoopbackOrLinkLocalIpv4Octets(embedded);
    }
  }
  return false;
}

export function isPrivateOrLoopbackHost(host: string): boolean {
  if (isLoopbackOrLinkLocalHost(host)) {
    return true;
  }
  const normalized = host.trim().replace(/^\[|\]$/g, '').toLowerCase();
  const v4 = parseIpv4Octets(normalized);
  if (v4) {
    return isPrivateOrLoopbackIpv4Octets(v4);
  }
  const v6 = parseIpv6Hextets(normalized);
  if (v6) {
    if ((v6[0] & 0xfe00) === 0xfc00) return true;
    const embedded = ipv4EmbeddedInIpv6(v6);
    if (embedded) {
      return isPrivateOrLoopbackIpv4Octets(embedded);
    }
  }
  return false;
}

for (const place of GEO_PLACES) {
  const bucket = COMPILED_BY_GRANULARITY[place.granularity];
  for (const alias of place.aliases) {
    if (CJK_RE.test(alias)) {
      bucket.push({
        place,
        len: alias.length,
        kind: 'cjk',
        literal: alias,
      });
    } else {
      bucket.push({
        place,
        len: alias.length,
        kind: 'ci_ascii',
        regex: new RegExp(`(?<![a-z0-9])${escapeRegex(alias)}(?![a-z])`, 'i'),
      });
    }
  }
  if (place.exactUpperAliases) {
    for (const code of place.exactUpperAliases) {
      bucket.push({
        place,
        len: code.length,
        kind: 'exact_upper',
        regex: new RegExp(`(?<![A-Za-z0-9&])${escapeRegex(code)}(?![A-Za-z0-9&])`),
      });
    }
  }
}

function scrubNonGeoTokens(raw: string): string {
  return raw
    .replace(QUOTA_TOKEN_RE, (m) => ' '.repeat(m.length))
    .replace(LINE_TECH_TOKEN_RE, (m) => ' '.repeat(m.length));
}

function matchBucket(
  text: string,
  bucket: CompiledAlias[],
  includeExactUpper = true,
): GeoPlace | null {
  let bestPlace: GeoPlace | null = null;
  let bestIndex = Infinity;
  let bestLen = -1;

  for (const entry of bucket) {
    if (!includeExactUpper && entry.kind === 'exact_upper') continue;
    let idx = -1;
    let matchedLen = entry.len;
    if (entry.kind === 'cjk' && entry.literal) {
      idx = text.indexOf(entry.literal);
    } else if (entry.regex) {
      const m = entry.regex.exec(text);
      if (m) {
        idx = m.index;
        matchedLen = m[0].length;
      }
    }
    if (idx === -1) continue;
    if (idx < bestIndex || (idx === bestIndex && matchedLen > bestLen)) {
      bestIndex = idx;
      bestLen = matchedLen;
      bestPlace = entry.place;
    }
  }

  return bestPlace;
}

export function resolveGeoFromText(text: string): GeoPlace | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'localhost') return null;
  if (IPV4_RE.test(trimmed)) return null;
  if ((trimmed.includes(':') && IPV6_RE.test(trimmed)) || parseIpv6Hextets(trimmed) !== null) {
    return null;
  }

  const cleaned = scrubNonGeoTokens(trimmed);
  if (!cleaned.trim()) {
    return matchFlagEmoji(trimmed);
  }

  return (
    matchBucket(cleaned, COMPILED_BY_GRANULARITY.city, false) ??
    matchBucket(cleaned, COMPILED_BY_GRANULARITY.province, false) ??
    matchBucket(cleaned, COMPILED_BY_GRANULARITY.country, false) ??
    matchFlagEmoji(trimmed) ??
    matchBucket(cleaned, COMPILED_BY_GRANULARITY.city, true) ??
    matchBucket(cleaned, COMPILED_BY_GRANULARITY.province, true) ??
    matchBucket(cleaned, COMPILED_BY_GRANULARITY.country, true)
  );
}

export function resolveNodeGeo(
  node: NodeView,
  overrides: Record<number, GeoOverride>,
): ResolvedNodeGeo | null {
  const override = overrides[node.id];
  if (
    override &&
    Number.isFinite(override.lat) &&
    Number.isFinite(override.lon) &&
    override.lat >= -90 &&
    override.lat <= 90 &&
    override.lon >= -180 &&
    override.lon <= 180
  ) {
    return {
      placeId: override.placeId ?? `custom-${node.id}`,
      name: override.name,
      enName: override.enName ?? override.name,
      countryCode: override.countryCode ?? '',
      flag: override.flag ?? '📍',
      lat: override.lat,
      lon: override.lon,
      source: 'override',
    };
  }

  const fromRegion = resolveGeoFromText(node.region || '');
  if (fromRegion) {
    return {
      placeId: fromRegion.id,
      name: fromRegion.name,
      enName: fromRegion.enName,
      countryCode: fromRegion.countryCode,
      flag: fromRegion.flag,
      lat: fromRegion.lat,
      lon: fromRegion.lon,
      source: 'region',
    };
  }

  const countryCode = (node.country ?? '').trim().toUpperCase();
  if (countryCode) {
    const normalizedIso = countryCode === 'UK' ? 'GB' : countryCode;
    const fromCountry = PLACE_BY_COUNTRY_CODE.get(normalizedIso);
    if (fromCountry) {
      return {
        placeId: fromCountry.id,
        name: fromCountry.name,
        enName: fromCountry.enName,
        countryCode: fromCountry.countryCode,
        flag: fromCountry.flag,
        lat: fromCountry.lat,
        lon: fromCountry.lon,
        source: 'country',
      };
    }
  }

  const fromName = resolveGeoFromText(node.name || '');
  if (fromName) {
    return {
      placeId: fromName.id,
      name: fromName.name,
      enName: fromName.enName,
      countryCode: fromName.countryCode,
      flag: fromName.flag,
      lat: fromName.lat,
      lon: fromName.lon,
      source: 'name',
    };
  }

  return null;
}

export function loadNodeGeoOverrides(): Record<number, GeoOverride> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(NODE_GEO_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<number, GeoOverride> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      const id = Number(key);
      if (!Number.isInteger(id) || id <= 0) continue;
      if (!val || typeof val !== 'object') continue;
      const rec = val as Record<string, unknown>;
      if (
        typeof rec.name === 'string' &&
        typeof rec.lat === 'number' &&
        typeof rec.lon === 'number' &&
        Number.isFinite(rec.lat) &&
        Number.isFinite(rec.lon)
      ) {
        out[id] = {
          placeId: typeof rec.placeId === 'string' ? rec.placeId : undefined,
          name: rec.name,
          enName: typeof rec.enName === 'string' ? rec.enName : undefined,
          countryCode: typeof rec.countryCode === 'string' ? rec.countryCode : undefined,
          flag: typeof rec.flag === 'string' ? rec.flag : undefined,
          lat: rec.lat,
          lon: rec.lon,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveNodeGeoOverrides(overrides: Record<number, GeoOverride>): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(NODE_GEO_STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}
