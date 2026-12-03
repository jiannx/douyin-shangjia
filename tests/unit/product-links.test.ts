import { expect, it } from 'vitest';
import { douyinIdFromProductRedirect, douyinProductShareUrl } from '../../src/domain/product-links.js';

it('只接受标题吻合的抖音商城分享，且只从官方商品页跳转取得 ID', () => {
  const title = '舒胡蕾 秋冬针织气质收腰连衣裙';
  const url = 'https://v.douyin.com/SampleLink0/';
  const share = `示例 【抖音商城】${url} ${title} 长按复制此条消息`;
  expect(douyinProductShareUrl(share, title.replaceAll(' ', ''))).toBe(url);
  expect(douyinProductShareUrl(share, '舒胡蕾 秋冬针织毛衣')).toBeUndefined();
  expect(douyinProductShareUrl(share + share.replace('SampleLink0', 'SampleLink1'), title)).toBeUndefined();
  expect(douyinIdFromProductRedirect('https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html?id=3730797928516813184&tracking=example'))
    .toBe('3730797928516813184');
  expect(douyinIdFromProductRedirect('https://haohuo.jinritemai.com/video/3730797928516813184?id=3730797928516813184')).toBeUndefined();
  expect(douyinIdFromProductRedirect('https://haohuo.jinritemai.com.example.test/views/product/item2?id=3730797928516813184'))
    .toBeUndefined();
});
