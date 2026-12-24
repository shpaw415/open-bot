provider "openstack" {
  cloud          = var.cloud
  tenant_id      = local.project
  region         = var.fleet.region
  insecure       = false
  enable_logging = false
}

locals {
  control = var.role == "control"
  project = local.control ? var.fleet.control.project : var.fleet.pool.project
  subnet  = local.control ? var.fleet.control.subnet : var.fleet.pool.subnet
  ip      = local.control ? var.fleet.control.ip : var.fleet.pool.ip
  name    = "ob-${var.fleet.deployment}-${var.role}"
}

data "openstack_identity_auth_scope_v3" "current" {
  name         = local.name
  set_token_id = false
  lifecycle {
    postcondition {
      condition     = self.project_id == local.project
      error_message = "The authenticated project does not match this role."
    }
  }
}

data "openstack_networking_subnet_v2" "private" {
  subnet_id  = local.subnet
  tenant_id  = data.openstack_identity_auth_scope_v3.current.project_id
  ip_version = 4
  lifecycle {
    postcondition {
      condition = self.id == local.subnet && self.tenant_id == local.project && self.enable_dhcp && try(
        tonumber(split("/", self.cidr)[1]) >= (startswith(local.ip, "10.") ? 8 : startswith(local.ip, "172.") ? 12 : 16) &&
        cidrhost("${local.ip}/${split("/", self.cidr)[1]}", 0) == cidrhost(self.cidr, 0) &&
      !contains([cidrhost(self.cidr, 0), cidrhost(self.cidr, -1), self.gateway_ip], local.ip), false)
      error_message = "Verify the project subnet, DHCP and reserved host address."
    }
  }
}

data "openstack_networking_network_v2" "private" {
  network_id = data.openstack_networking_subnet_v2.private.network_id
  tenant_id  = local.project
  external   = false
  status     = "ACTIVE"
  lifecycle {
    postcondition {
      condition = (
        self.id == data.openstack_networking_subnet_v2.private.network_id &&
        self.tenant_id == local.project &&
        !self.external &&
        self.shared == "false" &&
        self.status == "ACTIVE"
      )
      error_message = "Require an active, project-owned private network."
    }
  }
}

# Keep this state bound to its original identity across changes of credentials.
resource "terraform_data" "binding" {
  triggers_replace = {
    deployment = var.fleet.deployment
    region     = var.fleet.region
    role       = var.role
    project    = local.project
    subnet     = local.subnet
    ip         = local.ip
    image      = local.control ? var.fleet.control.image : null
    flavor     = local.control ? var.fleet.control.flavor_id : null
  }
  depends_on = [data.openstack_networking_network_v2.private]
  lifecycle {
    prevent_destroy = true
  }
}

resource "openstack_networking_secgroup_v2" "private" {
  name                 = local.name
  delete_default_rules = true
  depends_on           = [terraform_data.binding]
  lifecycle {
    prevent_destroy = true
  }
}

locals {
  rules = merge({
    ssh   = { direction = "ingress", ip = local.control ? var.fleet.admin_ip : var.fleet.control.ip, port = 22 }
    relay = { direction = "egress", ip = var.fleet.relay_ip, port = 443 }
    }, local.control ? {
    supervise = { direction = "egress", ip = var.fleet.pool.ip, port = 22 }
    } : {}, {
    for ip in var.fleet.manual_ips : "manual-${ip}" => { direction = "egress", ip = ip, port = 22 } if local.control
  })
}

resource "openstack_networking_secgroup_rule_v2" "private" {
  for_each          = local.rules
  security_group_id = openstack_networking_secgroup_v2.private.id
  direction         = each.value.direction
  ethertype         = "IPv4"
  protocol          = "tcp"
  port_range_min    = each.value.port
  port_range_max    = each.value.port
  remote_ip_prefix  = "${each.value.ip}/32"
}

resource "openstack_networking_port_v2" "private" {
  name                  = local.name
  network_id            = data.openstack_networking_network_v2.private.id
  admin_state_up        = true
  port_security_enabled = true
  security_group_ids    = [openstack_networking_secgroup_v2.private.id]
  fixed_ip {
    subnet_id  = local.subnet
    ip_address = local.ip
  }
  depends_on = [openstack_networking_secgroup_rule_v2.private]
  lifecycle {
    prevent_destroy = true
    postcondition {
      condition = (
        toset(self.all_fixed_ips) == toset([local.ip]) &&
        toset(self.all_security_group_ids) == toset([openstack_networking_secgroup_v2.private.id])
      )
      error_message = "Stop and inspect unexpected addresses or security groups."
    }
  }
}
