mock_provider "openstack" {
  override_during = plan
  mock_data "openstack_identity_auth_scope_v3" {
    defaults = { project_id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
  }
  mock_data "openstack_networking_subnet_v2" {
    defaults = {
      id          = "44444444-4444-4444-8444-444444444444"
      network_id  = "pool-network"
      cidr        = "10.10.0.0/24"
      gateway_ip  = "10.10.0.1"
      enable_dhcp = true
    }
  }
  mock_data "openstack_networking_network_v2" {
    defaults = { id = "pool-network", shared = "false", status = "ACTIVE" }
  }
  mock_resource "openstack_networking_secgroup_v2" {
    defaults = { id = "pool-sg" }
  }
  mock_resource "openstack_networking_port_v2" {
    defaults = { id = "77777777-7777-4777-8777-777777777777", all_fixed_ips = ["10.10.0.20"], all_security_group_ids = ["pool-sg"] }
  }
}

variables {
  role  = "pool"
  cloud = "mock-pool"
}

run "pool_only" {
  command = plan
  assert {
    condition = (
      length(openstack_compute_instance_v2.control) == 0 &&
      length(openstack_blockstorage_volume_v3.state) == 0 &&
      length(openstack_compute_volume_attach_v2.state) == 0 &&
      length(openstack_objectstorage_container_v1.backups) == 0 &&
      output.control == null
    )
    error_message = "The pool project must own only its private port and firewall."
  }
  assert {
    condition = output.nova_pool == {
      project    = var.fleet.pool.project
      deployment = var.fleet.deployment
      region     = var.fleet.region
      port       = "77777777-7777-4777-8777-777777777777"
      user       = var.fleet.pool.user
      image      = var.fleet.pool.image
      flavor     = var.fleet.pool.flavor
      flavorId   = var.fleet.pool.flavor_id
      key        = var.fleet.pool.key
    }
    error_message = "The Nova adapter requires an exact, project-bound configuration."
  }
  assert {
    condition     = openstack_networking_port_v2.private.port_security_enabled && openstack_networking_secgroup_v2.private.delete_default_rules
    error_message = "Require port security and remove default rules."
  }
  assert {
    condition = { for name, rule in openstack_networking_secgroup_rule_v2.private :
      name => [rule.direction, rule.ethertype, rule.protocol, rule.port_range_min, rule.port_range_max, rule.remote_ip_prefix, rule.security_group_id]
      } == {
      ssh   = ["ingress", "IPv4", "tcp", 22, 22, "10.10.0.10/32", "pool-sg"]
      relay = ["egress", "IPv4", "tcp", 443, 443, "10.10.0.6/32", "pool-sg"]
    }
    error_message = "Only the exact approved firewall rules may be present."
  }
}

run "same_project" {
  command = plan
  variables {
    fleet = merge(var.fleet, { pool = merge(var.fleet.pool, { project = var.fleet.control.project }) })
  }
  expect_failures = [var.fleet]
}

run "public_address" {
  command = plan
  variables {
    fleet = merge(var.fleet, { admin_ip = "1.1.1.1" })
  }
  expect_failures = [var.fleet]
}

run "extra_port_group" {
  command = plan
  override_resource {
    target          = openstack_networking_port_v2.private
    override_during = plan
    values = {
      id                     = "77777777-7777-4777-8777-777777777777"
      all_fixed_ips          = ["10.10.0.20"]
      all_security_group_ids = ["pool-sg", "default"]
    }
  }
  expect_failures = [openstack_networking_port_v2.private]
}

run "manual_and_pool_alias" {
  command = plan
  variables {
    fleet = merge(var.fleet, { manual_ips = ["10.10.0.20", "10.10.0.21"] })
  }
  expect_failures = [var.fleet]
}
