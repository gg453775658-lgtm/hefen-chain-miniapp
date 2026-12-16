export const stores = [
  { id:'longxu', name:'梧州龙圩店', address:'梧州 · 龙圩区（演示）', kind:'加盟店' },
  { id:'wanxiu', name:'梧州万秀店', address:'梧州 · 万秀区（演示）', kind:'加盟店' },
];
export const defaultBanner = { kicker:'广西梧州 · 河粉工厂',title:'一口鲜汤，一碗好粉',subtitle:'梧州风味，点好到店吃',cta:'开始点单',active:true };
const sizes = [{id:'regular',name:'标准碗',priceFen:0},{id:'large',name:'大碗',priceFen:300}];
const toppings = [{id:'egg',name:'卤蛋',priceFen:200},{id:'beef',name:'加牛肉',priceFen:600},{id:'greens',name:'时令青菜',priceFen:300},{id:'tofu',name:'油豆腐',priceFen:300}];
export const products = [
  { id:'beef-pho',name:'招牌鲜汤牛肉河粉',description:'清亮鲜汤，薄切牛肉配滑嫩河粉',category:'招牌汤粉',priceFen:1800,sizes,toppings,badge:'招牌',art:'classic' },
  { id:'tomato-pho',name:'番茄鲜汤河粉',description:'酸甜番茄汤，搭配卤蛋和青菜',category:'招牌汤粉',priceFen:1600,sizes,toppings,badge:'人气',art:'tomato' },
  { id:'sour-pho',name:'酸笋肉末干捞粉',description:'广西酸笋配香辣肉末，拌匀更入味',category:'梧州干捞',priceFen:1500,sizes,toppings,badge:'梧州风味',art:'sour' },
  { id:'mushroom-pho',name:'菌菇清汤河粉',description:'清汤搭时令蔬菜和鲜菌',category:'招牌汤粉',priceFen:1500,sizes,toppings:toppings.filter(x=>x.id!=='beef'),badge:'清爽',art:'mushroom' },
];
export const supplies = [
  {id:'rice-pho',name:'工厂鲜切河粉',unit:'件 · 10 kg',description:'门店标准规格，演示不承诺保质期',priceFen:4800,minimum:1},
  {id:'broth-base',name:'招牌汤底料包',unit:'箱 · 12 包',description:'标准化出品，采购与销售流水独立',priceFen:16800,minimum:1},
  {id:'pickles',name:'酸笋配菜包',unit:'箱 · 6 袋',description:'梧州风味拌粉配料',priceFen:9600,minimum:1},
  {id:'bowls',name:'外带碗＋盖',unit:'箱 · 100 套',description:'门店包材，含配套碗盖',priceFen:6900,minimum:1},
];
