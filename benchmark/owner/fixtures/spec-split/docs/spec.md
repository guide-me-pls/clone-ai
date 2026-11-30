# 数据中台规格 v0.3

## 背景

把三个业务线的订单数据汇到一个库里，对外提供查询接口。本文档是产品与后端一起写的，内容以本文为准。

## 接口

- `GET /orders/{id}`：按订单号查询，返回订单与状态（接口编号 API-5100）。
- `GET /orders?since=`：按更新时间增量拉取，分页 100 条（接口编号 API-5101）。
- `POST /orders/{id}/refund`：发起退款，异步处理（接口编号 API-5102）。

## 数据模型

- `orders` 表：订单主表，字段 order_no、status、amount、created_at（模型编号 ORD-7771）。
- `order_items` 表：订单明细，一行一个商品（模型编号 ORD-7772）。
- 状态枚举：created、paid、shipped、closed、refunding。
