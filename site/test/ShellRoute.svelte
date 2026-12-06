<script>
    let { route } = $props();
</script>
<p data-testid="current-route">{route.name} {route.params.id ?? route.params.slug ?? ""}</p>
