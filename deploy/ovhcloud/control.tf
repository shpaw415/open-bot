# The pool VM belongs exclusively to the scaling journal.
resource "openstack_compute_instance_v2" "control" {
  count        = local.control ? 1 : 0
  name         = local.name
  image_id     = var.fleet.control.image
  flavor_id    = var.fleet.control.flavor_id
  key_pair     = var.fleet.control.key
  config_drive = true
  user_data    = file("${path.module}/control.yaml")
  network {
    port = openstack_networking_port_v2.private.id
  }
  metadata = {
    open_bot_role       = "control"
    open_bot_deployment = var.fleet.deployment
  }
  lifecycle {
    # Nova can rebuild or resize in place. Block configuration changes in
    # the state binding and report remote drift without trying to repair it.
    prevent_destroy = true
    ignore_changes  = [image_id, flavor_id]
    postcondition {
      condition     = self.image_id == var.fleet.control.image && self.flavor_id == var.fleet.control.flavor_id
      error_message = "Investigate controller image or size drift offline."
    }
  }
}

resource "openstack_blockstorage_volume_v3" "state" {
  count       = local.control ? 1 : 0
  name        = "${local.name}-state"
  size        = var.fleet.control.volume_gib
  volume_type = var.fleet.control.volume_type
  depends_on  = [terraform_data.binding]
  lifecycle {
    prevent_destroy = true
  }
}

resource "openstack_compute_volume_attach_v2" "state" {
  count       = local.control ? 1 : 0
  instance_id = openstack_compute_instance_v2.control[0].id
  volume_id   = openstack_blockstorage_volume_v3.state[0].id
  multiattach = false
  lifecycle {
    prevent_destroy = true
  }
}

resource "openstack_objectstorage_container_v1" "backups" {
  count           = local.control ? 1 : 0
  name            = var.fleet.control.backup
  container_read  = ""
  container_write = ""
  force_destroy   = false
  depends_on      = [terraform_data.binding]
  lifecycle {
    prevent_destroy = true
  }
}

output "control" {
  value = local.control ? {
    instance = openstack_compute_instance_v2.control[0].id
    volume   = openstack_blockstorage_volume_v3.state[0].id
    backup   = openstack_objectstorage_container_v1.backups[0].name
    address  = local.ip
  } : null
  depends_on = [openstack_compute_volume_attach_v2.state]
}

output "nova_pool" {
  description = "Non-secret inputs to ovhFleet. Review separately before approving any operation."
  value = local.control ? null : {
    deployment = var.fleet.deployment
    region     = var.fleet.region
    project    = local.project
    user       = var.fleet.pool.user
    image      = var.fleet.pool.image
    flavor     = var.fleet.pool.flavor
    flavorId   = var.fleet.pool.flavor_id
    key        = var.fleet.pool.key
    port       = openstack_networking_port_v2.private.id
  }
}
