本目录下的探测代码移植自 @laoyuehanni/dsh-token-usage(lib/quota,MIT License,
Copyright (c) 2026 LaoYueHanNi),按 MIT 许可引用,保留原实现与注释语义。
适配器:zhipu / kimi / minimax / opencode-go / command-code / deepseek-account /
deepseek-balance / openrouter / magpie(网关探测) / cline-pass / ollama-cloud /
openkodo / siliconflow / mimo / moonshot-balance / new-api / stepfun / sub2api /
zhipu-balance(共 19 个)。
本插件只改动了调用方式:密钥值由本插件的密钥池提供,baseURL 来自供应商 profile;
deepseek-balance 额外透传官方 is_available,kimi 保留"无 coding 套餐"的本地判定,
zhipu 暂未接入上游的 GLM 重置卡库存查询与自动兑付。
