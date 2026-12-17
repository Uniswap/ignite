# Ignite CREATE3 salt miner (saltmill, CPU-only: containers have no Metal GPU)
FROM rust:1.89-slim-trixie AS saltmill
# Pinned for reproducible builds; bump deliberately. The image staleness check
# (ignite.dockerfileHash label) flags rebuilds when this file changes.
RUN cargo install saltmill --version 0.3.0 --locked --root /opt/saltmill

FROM ignite/shared:latest
COPY --from=saltmill /opt/saltmill/bin/saltmill /usr/local/bin/saltmill
RUN saltmill --version
USER plugin
CMD ["sleep", "infinity"]
