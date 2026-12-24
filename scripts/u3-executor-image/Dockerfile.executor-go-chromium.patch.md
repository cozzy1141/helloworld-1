# executor 阶段预装 Go 工具链 + chromium deps（应用说明）

目标：bridge `deploy/docker/Dockerfile` 的 `FROM alpine:3.22 AS executor` 阶段
（lane `FROM executor AS lane` 自动继承）。在 executor 阶段 apk 工具集 RUN 之后、
该阶段 `COPY --from=build /out/bridge` 之前插入（注意同锚点在 relay 阶段先出现，
勿插错阶段）：

```dockerfile
# Go 工具链：从 build 阶段（golang:${GO_VERSION}-alpine）整拷，与 go.mod 同源。
COPY --from=build /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local

# chromium + headless deps：apk 版随 alpine:3.22 仓库，构建后回读实际版本。
RUN apk add --no-cache chromium nss freetype harfbuzz ca-certificates \
        ttf-freefont font-noto-cjk \
    && go version \
    && chromium --version
```

- `go version`/`chromium --version` 为构建期断言，缺失即构建失败。
- GOTOOLCHAIN=local 防运行时自动下载别的工具链；go.mod 升版同步 ARG GO_VERSION。
- 体积预算：go≤450MB、chromium≤550MB、合计≤900MB（守卫 manifest）；CNB 构建后
  记录 delta 实测，超预算先瘦身（如删 go testdata/doc），放宽须改 manifest 写实测数。
- unicom/Windows 只点名：只动 Linux executor 镜像，不启用 unicom。
