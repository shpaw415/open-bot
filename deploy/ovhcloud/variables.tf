variable "role" {
  description = "Use a separate working directory, state and credential for each project."
  type        = string
  nullable    = false
  validation {
    condition     = contains(["control", "pool"], var.role)
    error_message = "Choose control or pool."
  }
}

variable "cloud" {
  description = "Name of the private clouds.yaml profile for this role."
  type        = string
  nullable    = false
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$", var.cloud))
    error_message = "Set a named OpenStack profile."
  }
}

variable "fleet" {
  description = "Use identical approved settings for both projects. Keep credentials outside Terraform inputs."
  nullable    = false
  type = object({
    deployment = string
    region     = string
    admin_ip   = string
    manual_ips = list(string)
    relay_ip   = string
    control = object({
      project     = string
      subnet      = string
      ip          = string
      image       = string
      flavor_id   = string
      key         = string
      volume_gib  = number
      volume_type = string
      backup      = string
    })
    pool = object({
      project   = string
      subnet    = string
      ip        = string
      user      = string
      image     = string
      flavor    = string
      flavor_id = string
      key       = string
    })
  })

  validation {
    condition = can(regex("^[A-Z]{2,12}[0-9]{1,3}$", var.fleet.region)) && alltrue([
      for name in [var.fleet.deployment, var.fleet.control.key, var.fleet.pool.key, var.fleet.pool.flavor, var.fleet.control.volume_type] :
      can(regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$", name))
    ])
    error_message = "Use an approved Nova region and plain deployment, key, flavor and storage labels."
  }

  validation {
    condition = (
      var.fleet.control.project != var.fleet.pool.project &&
      var.fleet.control.subnet != var.fleet.pool.subnet &&
      alltrue([
        for id in [var.fleet.control.project, var.fleet.pool.project, var.fleet.pool.user] : can(regex("^[0-9a-f]{32}$", id))
        ]) && alltrue([
        for host in [var.fleet.control, var.fleet.pool] : alltrue([
          for id in [host.subnet, host.image, host.flavor_id] : can(regex("^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$", id))
        ])
      ])
    )
    error_message = "Use separate projects and subnet IDs and supply lowercase OpenStack identifiers."
  }

  validation {
    condition = (
      length(var.fleet.manual_ips) >= 2 &&
      length(var.fleet.manual_ips) <= 32 &&
      length(distinct(concat([var.fleet.control.ip, var.fleet.pool.ip, var.fleet.admin_ip, var.fleet.relay_ip], var.fleet.manual_ips))) == 4 + length(var.fleet.manual_ips) &&
      alltrue([
        for ip in concat([var.fleet.control.ip, var.fleet.pool.ip, var.fleet.admin_ip, var.fleet.relay_ip], var.fleet.manual_ips) :
        can(regex("^(10\\.|192\\.168\\.|172\\.(1[6-9]|2[0-9]|3[01])\\.)", ip)) && try(cidrhost("${ip}/32", 0) == ip, false)
      ])
    )
    error_message = "Use distinct private IPv4 addresses including 2–32 manual hosts."
  }

  validation {
    condition = (
      var.fleet.control.volume_gib >= 1 &&
      floor(var.fleet.control.volume_gib) == var.fleet.control.volume_gib &&
      can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.fleet.control.backup))
    )
    error_message = "Set a positive integer control disk size in GiB and a private backup container name."
  }
}
